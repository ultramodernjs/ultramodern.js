import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { assertAcceptanceReceipt } from '../ultramodern-production-readiness/published-create-proof/acceptance-receipt.mjs';
import { readReleaseManifest } from '../ultramodern-publish/lib/source-create-proof/release-manifest.mjs';
import { verifyRendererFeatureReceipt } from './feature-gates.mjs';

const { values } = parseArgs({
  options: {
    manifest: { type: 'string' },
    receipt: { type: 'string' },
    'acceptance-receipt': { type: 'string' },
    'run-identity': { type: 'string' },
  },
});
/** @param {keyof typeof values} option */
function required(option) {
  const value = values[option];
  if (value === undefined || value.trim().length === 0)
    throw new Error(`--${option} is required`);
  return value;
}
const manifestPath = required('manifest');
const receiptPath = required('receipt');
const acceptanceReceiptPath = required('acceptance-receipt');
const runIdentity = required('run-identity');
const release = readReleaseManifest({ manifestPath });
assertAcceptanceReceipt(
  JSON.parse(fs.readFileSync(acceptanceReceiptPath, 'utf8')),
  {
    release,
    expectedMode: 'source',
    runIdentity,
  },
);
verifyRendererFeatureReceipt({
  receiptPath,
  acceptanceReceiptPath,
  runIdentity,
  mode: 'source',
  binding: {
    sourceRevision: release.source.commit,
    releaseVersion: release.release.version,
    manifestSha256: release.manifestSha256,
    frameworkCohortDigest: release.cohortDigest,
  },
});
