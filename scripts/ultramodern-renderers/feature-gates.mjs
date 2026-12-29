import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import {
  assertAcceptanceReceipt,
  readAcceptanceReceipt,
} from '../ultramodern-production-readiness/published-create-proof/acceptance-receipt.mjs';

const loopbackAddresses = new BlockList();
loopbackAddresses.addSubnet('127.0.0.0', 8, 'ipv4');
loopbackAddresses.addAddress('::1', 'ipv6');
loopbackAddresses.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

export const requiredRendererFeatureRows = Object.freeze({
  'localized-navigation': [
    'solidNavigation',
    'octaneNavigation',
    'strictGeneratedTypes',
    'acceptedNativeTuples',
    'nativeMasks',
    'blockers',
    'documentLifetime',
  ],
  'generated-solid': [
    'strictGeneratedTypes',
    'sameNativeOwner',
    'retainedHydration',
    'nativeActions',
    'nativeNavigation',
    'requestIsolation',
    'incrementalStreaming',
    'cancellation',
    'noDocumentReload',
  ],
  'dev-refresh': [
    'noDocumentReload',
    'retainedHostState',
    'currentSameHostSsr',
  ],
  'prebuilt-worker': [
    'requestIsolation',
    'ssrBeforeHydration',
    'cancellation',
    'boundedRecovery',
  ],
  'generated-worker': [
    'generatedPublicWorkspace',
    'requestIsolation',
    'ssrBeforeHydration',
    'cancellation',
    'boundedRecovery',
  ],
});
/**
 * @typedef {ReturnType<typeof rendererFeatureBinding>} Binding
 * @typedef {{status?: string | undefined, binding: Binding, checks: Record<string,boolean>, evidence: {path:string,sha256:string}[]}} FeatureRow
 * @typedef {{passed:boolean,mode:string,binding:{runIdentity:string,source:{commit:string},release:{version:string},manifest:{sha256:string,cohortDigest:string}}}} Acceptance
 */
/** @param {string} file */
export const digestFile = file =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** @param {{sourceRevision:string, release:{version:string},manifestSha256:string,cohortDigest:string}} cohort */
export const rendererFeatureBinding = cohort => ({
  sourceRevision: cohort.sourceRevision,
  releaseVersion: cohort.release.version,
  manifestSha256: cohort.manifestSha256,
  frameworkCohortDigest: cohort.cohortDigest,
});
/** @param {unknown} value */
export function normalizeRegistryUrl(value) {
  assert(
    typeof value === 'string' && value.trim().length > 0,
    'Invalid acceptance registry URL',
  );
  const url = new URL(value);
  assert(
    ['https:', 'http:'].includes(url.protocol) &&
      url.username === '' &&
      url.password === '' &&
      url.hash === '' &&
      url.search === '',
    'Invalid acceptance registry URL',
  );
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/`;
  return url.href;
}
/**
 * Bind acceptance to the registry actually selected by its execution mode.
 * @param {string} mode
 * @param {{sourceRegistry?: {registryUrl: string} | undefined, publishedRegistryUrl?: string}} [options]
 */
export function rendererAcceptanceRegistryUrl(
  mode,
  { sourceRegistry, publishedRegistryUrl } = {},
) {
  assert(
    ['source', 'published'].includes(mode),
    'Unknown renderer acceptance mode',
  );
  const selected = normalizeRegistryUrl(
    mode === 'source' ? sourceRegistry?.registryUrl : publishedRegistryUrl,
  );
  const url = new URL(selected);
  const hostname = url.hostname.startsWith('[')
    ? url.hostname.slice(1, -1)
    : url.hostname.replace(/\.+$/u, '');
  const addressType = isIP(hostname);
  const loopback =
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    Boolean(
      addressType &&
        loopbackAddresses.check(hostname, addressType === 4 ? 'ipv4' : 'ipv6'),
    );
  assert(
    mode === 'source'
      ? loopback && url.protocol === 'http:' && Number(url.port) >= 1024
      : !loopback,
    mode === 'source'
      ? 'Source acceptance requires its loopback ephemeral registry'
      : 'Published acceptance cannot use a loopback source registry',
  );
  return selected;
}
/** @param {string} row @returns {row is keyof typeof requiredRendererFeatureRows} */
function isFeatureRow(row) {
  return Object.hasOwn(requiredRendererFeatureRows, row);
}
/** @param {string} row @param {FeatureRow} receipt @param {Binding} binding @param {{evidenceRoot:string|undefined,verifyFiles:boolean}} options */
function assertRow(row, receipt, binding, { evidenceRoot, verifyFiles }) {
  assert(isFeatureRow(row), `Unknown renderer feature row ${row}`);
  assert.equal(receipt?.status, 'passed', `${row} did not pass`);
  assert.deepEqual(
    receipt.binding,
    binding,
    `${row} ran against another cohort`,
  );
  assert(
    receipt.checks &&
      Object.values(receipt.checks).every(value => value === true),
    `${row} contains failed or skipped checks`,
  );
  for (const check of requiredRendererFeatureRows[row])
    assert.equal(
      receipt.checks[check],
      true,
      `${row} did not execute ${check}`,
    );
  assert(
    Array.isArray(receipt.evidence) && receipt.evidence.length > 0,
    `${row} has no runtime evidence`,
  );
  for (const evidence of receipt.evidence) {
    assert.equal(typeof evidence.path, 'string', `${row} has no evidence path`);
    assert.match(
      evidence.sha256,
      /^[a-f0-9]{64}$/u,
      `${row} has invalid evidence digest`,
    );
    assert(path.isAbsolute(evidence.path), `${row} evidence must be absolute`);
    if (evidenceRoot !== undefined && evidenceRoot !== '') {
      const relative = path.relative(path.resolve(evidenceRoot), evidence.path);
      assert(
        !path.isAbsolute(relative) &&
          !relative.startsWith('..') &&
          relative.startsWith(`feature-${row}.`),
        `${row} evidence must belong to its distinct feature-row logs`,
      );
    }
    if (verifyFiles) {
      assert.equal(
        fs.realpathSync(evidence.path),
        path.resolve(evidence.path),
        `${row} evidence cannot be a symlink`,
      );
      const stat = fs.statSync(evidence.path);
      assert(
        stat.isFile() && stat.size > 0,
        `${row} evidence must be a nonempty ordinary file`,
      );
      assert.equal(
        digestFile(evidence.path),
        evidence.sha256,
        `${row} evidence changed`,
      );
    }
  }
  return receipt;
}
/** @param {string} row @param {FeatureRow} receipt @param {Binding} binding @param {{evidenceRoot?:string}} [options] */
export function assertRendererFeatureRow(
  row,
  receipt,
  binding,
  { evidenceRoot } = {},
) {
  return assertRow(row, receipt, binding, { evidenceRoot, verifyFiles: true });
}
/** @param {Acceptance} acceptance @param {Binding} binding @param {string} mode @param {string} runIdentity */
function assertErpBinding(acceptance, binding, mode, runIdentity) {
  assert.equal(acceptance.passed, true, 'ERP acceptance did not pass');
  assert.equal(acceptance.mode, mode, 'ERP acceptance mode mismatch');
  assert.equal(
    acceptance.binding?.runIdentity,
    runIdentity,
    'ERP producer run mismatch',
  );
  assert.equal(
    acceptance.binding?.source?.commit,
    binding.sourceRevision,
    'ERP source mismatch',
  );
  assert.equal(
    acceptance.binding?.release?.version,
    binding.releaseVersion,
    'ERP version mismatch',
  );
  assert.equal(
    acceptance.binding?.manifest?.sha256,
    binding.manifestSha256,
    'ERP manifest mismatch',
  );
  assert.equal(
    acceptance.binding?.manifest?.cohortDigest,
    binding.frameworkCohortDigest,
    'ERP cohort mismatch',
  );
}
/**
 * Verify downloaded immutable metadata without rerunning or inventing runtime observations.
 * @param {{receiptPath: string, acceptanceReceiptPath: string, runIdentity: string,
 *   binding: {sourceRevision: string, releaseVersion: string, manifestSha256: string, frameworkCohortDigest: string},
 *   release?: ReturnType<typeof import('../ultramodern-publish/lib/source-create-proof/release-manifest.mjs').readReleaseManifest>,
 *   mode?: string, registryUrl?: string}} options
 */
export function verifyRendererFeatureReceipt({
  release,
  receiptPath,
  acceptanceReceiptPath,
  binding,
  mode = 'source',
  runIdentity,
  registryUrl,
}) {
  assert(
    mode === 'source' || mode === 'published',
    'Unknown feature acceptance mode',
  );
  assert(
    typeof runIdentity === 'string' && runIdentity.trim().length > 0,
    'Producer run identity is required',
  );
  /** @type {{schema:string,schemaVersion:number,status:string,mode:string,runIdentity:string,binding:Binding,acceptanceReceiptSha256:string,evidenceRoot:string,rows:Record<string,FeatureRow>,registryUrl:string,sourceFeatureReceiptSha256:string|null}} */
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(
    receipt.schema,
    'bleedingdev.ultramodern.renderer-feature-acceptance',
  );
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.status, 'passed');
  assert.equal(receipt.mode, mode);
  assert.equal(receipt.runIdentity, runIdentity);
  assert.deepEqual(
    receipt.binding,
    binding,
    'Renderer features used another cohort',
  );
  const acceptance = readAcceptanceReceipt(acceptanceReceiptPath);
  if (release !== undefined) {
    assertAcceptanceReceipt(acceptance, {
      release,
      expectedMode: mode,
      runIdentity,
    });
  }
  assert.equal(
    receipt.acceptanceReceiptSha256,
    digestFile(acceptanceReceiptPath),
    'Renderer features must bind the actual ERP receipt bytes',
  );
  assertErpBinding(acceptance, binding, mode, runIdentity);
  assert.equal(typeof receipt.evidenceRoot, 'string');
  assert(path.isAbsolute(receipt.evidenceRoot));
  assert.deepEqual(
    Object.keys(receipt.rows).sort(),
    Object.keys(requiredRendererFeatureRows).sort(),
    'Every renderer feature row must execute exactly once',
  );
  const paths = new Set();
  for (const [row, result] of Object.entries(receipt.rows)) {
    assertRow(row, result, binding, {
      evidenceRoot: receipt.evidenceRoot,
      verifyFiles: false,
    });
    for (const evidence of result.evidence) {
      assert(
        !paths.has(evidence.path),
        'Renderer feature rows cannot share evidence files',
      );
      paths.add(evidence.path);
    }
  }
  assert.equal(receipt.registryUrl, normalizeRegistryUrl(receipt.registryUrl));
  if (mode === 'published') {
    assert.equal(
      receipt.registryUrl,
      normalizeRegistryUrl(acceptance.registry?.url),
      'Renderer registry must equal the accepted ERP registry',
    );
    assert.equal(
      receipt.registryUrl,
      normalizeRegistryUrl(registryUrl),
      'Renderer registry must equal the actual install registry',
    );
  }
  return receipt;
}
/** @param {{receiptPath:string,rows:Record<string,FeatureRow>,binding:Binding,mode:string,runIdentity:string,acceptanceReceiptPath:string,sourceFeatureReceiptPath?:string|undefined,sourceAcceptanceReceiptPath?:string|undefined,registryUrl:string,evidenceRoot:string}} options */
export function writeRendererFeatureReceipt({
  receiptPath,
  rows,
  binding,
  mode,
  runIdentity,
  acceptanceReceiptPath,
  sourceFeatureReceiptPath,
  sourceAcceptanceReceiptPath,
  registryUrl,
  evidenceRoot,
}) {
  assert(
    ['source', 'published'].includes(mode),
    'Unknown feature acceptance mode',
  );
  assert(
    typeof runIdentity === 'string' && runIdentity.length > 0,
    'Producer run identity is required',
  );
  assert(
    typeof evidenceRoot === 'string' && path.isAbsolute(evidenceRoot),
    'Feature evidence root must be absolute',
  );
  assert.deepEqual(
    Object.keys(rows).sort(),
    Object.keys(requiredRendererFeatureRows).sort(),
    'Every renderer feature row must execute exactly once',
  );
  const evidencePaths = new Set();
  for (const [row, result] of Object.entries(rows)) {
    assertRendererFeatureRow(row, result, binding, { evidenceRoot });
    for (const evidence of result.evidence) {
      assert(
        !evidencePaths.has(evidence.path),
        'Renderer feature rows cannot share evidence files',
      );
      evidencePaths.add(evidence.path);
    }
  }
  const acceptance = readAcceptanceReceipt(acceptanceReceiptPath);
  assertErpBinding(acceptance, binding, mode, runIdentity);
  const actualRegistryUrl = normalizeRegistryUrl(registryUrl);
  if (mode === 'published')
    assert.equal(
      actualRegistryUrl,
      normalizeRegistryUrl(acceptance.registry?.url),
      'Renderer registry must equal the accepted ERP registry',
    );
  let sourceFeatureReceiptSha256 = null;
  if (mode === 'published') {
    assert(
      sourceFeatureReceiptPath && sourceAcceptanceReceiptPath,
      'Published features require accepted source features and ERP receipt',
    );
    verifyRendererFeatureReceipt({
      receiptPath: sourceFeatureReceiptPath,
      acceptanceReceiptPath: sourceAcceptanceReceiptPath,
      binding,
      runIdentity,
      mode: 'source',
    });
    sourceFeatureReceiptSha256 = digestFile(sourceFeatureReceiptPath);
  } else
    assert(
      (sourceFeatureReceiptPath ?? '') === '' &&
        (sourceAcceptanceReceiptPath ?? '') === '',
      'Source features cannot consume source receipts',
    );
  const receipt = {
    schema: 'bleedingdev.ultramodern.renderer-feature-acceptance',
    schemaVersion: 1,
    status: 'passed',
    mode,
    runIdentity,
    binding,
    registryUrl: actualRegistryUrl,
    evidenceRoot,
    acceptanceReceiptSha256: digestFile(acceptanceReceiptPath),
    sourceFeatureReceiptSha256,
    rows,
  };
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: 'wx',
  });
  return receipt;
}
