#!/usr/bin/env node
// Fixed workflow commands. Job permissions, authentication and attempt bindings
// stay in GitHub Actions; these commands cannot publish packages.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isDirectRun } from './lib/direct-run.mjs';
import { assertRegistrySourceCommitUnpublished } from './lib/prepare-bleedingdev-packages/registry.mjs';
import { verifyReleaseArtifacts } from './lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { readPreviousReleaseAcceptance } from './lib/release-acceptance-gate.mjs';

/** @param {NodeJS.ProcessEnv} env @param {string} key */
function required(env, key) {
  const value = env[key];
  if (value === undefined || value === '')
    throw new Error(`${key} is required`);
  return value;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function record(value) {
  if (!isRecord(value)) throw new Error('Expected a JSON object');
  return value;
}

/** @param {unknown} value */
function text(value) {
  if (typeof value !== 'string' || value === '')
    throw new Error('Expected a non-empty string');
  return value;
}

/** @param {string} file @returns {unknown} */
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
/** @param {string} file */
const sha256 = file =>
  crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** @param {NodeJS.ProcessEnv} env */
function releaseManifest(env) {
  return verifyReleaseArtifacts(required(env, 'BLEEDINGDEV_RELEASE_DIR'), {
    tag: required(env, 'BLEEDINGDEV_PUBLISH_TAG'),
    version: required(env, 'PUBLISH_VERSION'),
  });
}

/** @param {NodeJS.ProcessEnv} env */
async function rejectPublishedSource(env) {
  const packageName = '@bleedingdev/modern-js-ultramodern-create';
  const requestedVersion = required(env, 'PUBLISH_VERSION');
  const sourceCommit = required(env, 'GITHUB_SHA');
  const sourceRepository = required(env, 'GITHUB_REPOSITORY');

  await assertRegistrySourceCommitUnpublished({
    packageName,
    requestedVersion,
    sourceCommit,
    sourceRepository,
  });
}

/** @param {NodeJS.ProcessEnv} env */
function verifyBundle(env) {
  const release = releaseManifest(env);
  if (
    release.manifest.source.repository !== required(env, 'GITHUB_REPOSITORY')
  ) {
    throw new Error(
      'Release artifact repository does not match this repository',
    );
  }
  execFileSync(
    'git',
    [
      'merge-base',
      '--is-ancestor',
      release.manifest.source.commit,
      required(env, 'GITHUB_SHA'),
    ],
    { stdio: 'inherit' },
  );
  fs.appendFileSync(
    required(env, 'GITHUB_OUTPUT'),
    `source_commit=${release.manifest.source.commit}\n`,
  );
}

/** @param {NodeJS.ProcessEnv} env */
function createPublishedIdentity(env) {
  const verified = releaseManifest(env);
  const manifest = verified.manifest;
  const manifestSha256 = verified.manifestSha256;
  const runId = required(env, 'GITHUB_RUN_ID');

  if (
    manifest.source.commit !== required(env, 'SOURCE_COMMIT') ||
    manifest.source.repository !== required(env, 'GITHUB_REPOSITORY')
  ) {
    throw new Error(
      'Release manifest source or release identity does not match this publish',
    );
  }
  const identity = {
    schema: 'bleedingdev.ultramodern.published-release-identity',
    schemaVersion: 2,
    releaseRunId: runId,
    producerArtifactIdentity: required(env, 'PRODUCER_ARTIFACT_IDENTITY'),
    producerRunAttempt: required(env, 'PRODUCER_RUN_ATTEMPT'),
    producerRunIdentity: required(env, 'PRODUCER_RUN_IDENTITY'),
    publicationRunAttempt: required(env, 'PUBLICATION_RUN_ATTEMPT'),
    source: manifest.source,
    release: manifest.release,
    cohortDigest: manifest.cohortDigest,
    manifestSha256,
    acceptanceReceiptSha256: sha256(
      required(env, 'BLEEDINGDEV_RELEASE_ACCEPTANCE_RECEIPT'),
    ),
    dryRun: false,
  };
  fs.writeFileSync(
    required(env, 'BLEEDINGDEV_RELEASE_IDENTITY'),
    `${JSON.stringify(identity, null, 2)}\n`,
  );
  fs.appendFileSync(
    required(env, 'GITHUB_OUTPUT'),
    `publication_run_attempt=${required(env, 'PUBLICATION_RUN_ATTEMPT')}\n`,
  );
}

/** @param {NodeJS.ProcessEnv} env */
async function assertPreviousReleaseSettled(env) {
  const { status, message } = await readPreviousReleaseAcceptance(env);
  const summary = [
    '## Previous live cohort',
    '',
    `- ${{ clear: 'Accepted', withdrawn: 'NOT ACCEPTED, withdrawn', blocked: 'Blocks this cohort' }[status]}: ${message}`,
    '',
  ].join('\n');
  const summaryPath = env['GITHUB_STEP_SUMMARY'];
  if (summaryPath !== undefined && summaryPath !== '') {
    fs.appendFileSync(summaryPath, summary);
  }
  if (status === 'blocked') {
    throw new Error(message);
  }
  if (status === 'withdrawn') {
    console.log(`::error title=Previous cohort not accepted::${message}`);
    return;
  }
  console.log(message);
}

/** @param {NodeJS.ProcessEnv} env */
function summarizeDelivery(env) {
  const outcome = record(
    readJson(required(env, 'BLEEDINGDEV_PUBLISH_OUTCOME')),
  );
  const dryRun = outcome['dryRun'];
  if (typeof dryRun !== 'boolean')
    throw new Error('Invalid publish outcome mode');
  const release = record(outcome['release']);
  const evidence = record(outcome['evidence']);
  const tractor = evidence['tractorAcceptance'];
  const published = evidence['publishedAcceptance'];
  if (
    dryRun
      ? tractor !== null || published !== null
      : !isRecord(tractor) || !isRecord(published)
  ) {
    throw new Error('Publish outcome evidence does not match delivery mode');
  }
  const baseline = dryRun ? null : text(record(tractor)['baselineRevision']);
  const version = text(release['version']);
  /** @param {unknown} execution */
  const runUrl = execution => {
    const run = record(record(execution)['workflowRun']);
    return `${required(env, 'GITHUB_SERVER_URL')}/${required(env, 'GITHUB_REPOSITORY')}/actions/runs/${text(run['id'])}`;
  };
  /** @param {string} label @param {boolean} value */
  const yesno = (label, value) =>
    value ? `passed (${label})` : 'skipped (dry run)';
  const lines = [];
  lines.push('## UltraModern publish delivery state');
  lines.push('');
  lines.push(
    dryRun
      ? `- Mode: dry run rehearsal of \`${version}\` — nothing below is promotable`
      : `- Mode: live publish of \`${version}\` @ \`${text(record(outcome['source'])['commit'])}\` ([publication](${runUrl(outcome)}), [published acceptance](${runUrl(outcome['acceptance'])}))`,
  );
  lines.push(
    `- Immutable bundle / ERP-10 accepted (source): ${
      isRecord(evidence['prepublishAcceptance']) ? 'passed' : 'missing'
    }`,
  );
  lines.push(
    `- npm \`${text(release['tag'])}\` cohort converged: ${yesno('verify-publication', !dryRun)}`,
  );
  lines.push(
    `- npm resolves the accepted ERP-10 closure: ${yesno('accept-published', published !== null)}`,
  );
  lines.push(
    `- Published Tractor Node/workerd/browser accepted: ${yesno('tractor-downstream', tractor !== null)}`,
  );
  lines.push(
    `- Tractor baseline used for published acceptance: ${baseline !== null ? `\`${baseline}\`` : 'none (dry run)'}`,
  );
  lines.push(
    baseline !== null
      ? `- Persistent Tractor adoption: REQUIRED, not automated by this workflow. Run published-mode acceptance using this release's exact bundle in a persistent ${required(env, 'TRACTOR_STORE_REPOSITORY')} checkout, push the passing report's \`applicationSourceRevision\` to main, then advance \`scripts/ultramodern-publish/tractor-baseline-revision\` to it. The uploaded report contains no recoverable application source.`
      : '- Persistent Tractor main promotion/adoption: not applicable to a dry run.',
  );
  fs.appendFileSync(
    required(env, 'GITHUB_STEP_SUMMARY'),
    `${lines.join('\n')}\n`,
  );
}

/** @param {NodeJS.ProcessEnv} env */
function sourceCommit(env) {
  const manifest = record(
    readJson(required(env, 'BLEEDINGDEV_RELEASE_MANIFEST')),
  );
  const commit = record(manifest['source'])['commit'];
  if (typeof commit !== 'string' || commit === '')
    throw new Error('Missing source commit');
  process.stdout.write(commit);
}

const commands = Object.freeze({
  'reject-published-source': rejectPublishedSource,
  'verify-bundle': verifyBundle,
  'create-published-identity': createPublishedIdentity,
  'assert-previous-release-settled': assertPreviousReleaseSettled,
  'summarize-delivery': summarizeDelivery,
  'source-commit': sourceCommit,
});

async function runWorkflowCommand(
  argv = process.argv.slice(2),
  env = process.env,
) {
  const command = Object.entries(commands).find(([name]) => name === argv[0]);
  if (argv.length !== 1 || command === undefined) {
    throw new Error(
      `Expected one workflow command: ${Object.keys(commands).join(', ')}`,
    );
  }
  await command[1](env);
}

if (isDirectRun(import.meta.url)) {
  runWorkflowCommand().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export { runWorkflowCommand };
