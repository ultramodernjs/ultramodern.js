import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  isRecord,
  validateNodeBackendFederationProofResult,
} from './backend-proof-contract.mjs';
import { BrowserSmokeError } from './contract.mjs';

/**
 * @typedef {{projectDir:string, expectedArtifacts?:unknown}} ProofOptions
 * @param {ProofOptions & {reportPath?:string}} options
 */
function readNodeBackendFederationProof({
  projectDir,
  reportPath = path.resolve(
    projectDir,
    '.codex/reports/node-backend-federation-proof/proof.json',
  ),
  expectedArtifacts,
}) {
  const root = path.resolve(projectDir);
  const resolvedReportPath = path.resolve(root, reportPath);
  const reportsRoot = path.join(root, '.codex/reports');
  const relativeReport = path.relative(reportsRoot, resolvedReportPath);
  if (
    relativeReport === '' ||
    path.isAbsolute(relativeReport) ||
    relativeReport === '..' ||
    relativeReport.startsWith(`..${path.sep}`)
  ) {
    throw new BrowserSmokeError(
      'Node backend federation proof report must be inside the project reports subtree',
      { reportPath: resolvedReportPath },
    );
  }
  const parts = path.relative(root, resolvedReportPath).split(path.sep);
  let currentPath = root;
  try {
    if (!fs.lstatSync(root).isDirectory()) {
      throw new BrowserSmokeError(
        'Node backend federation proof project must be an ordinary directory',
      );
    }
    for (const [index, part] of parts.entries()) {
      currentPath = path.join(currentPath, part);
      const stat = fs.lstatSync(currentPath);
      if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
        throw new BrowserSmokeError(
          'Node backend federation proof report and parents must be ordinary entries',
          { reportPath: resolvedReportPath, entryPath: currentPath },
        );
      }
    }
  } catch (error) {
    if (!isRecord(error) || error['code'] !== 'ENOENT') throw error;
    throw new BrowserSmokeError(
      'Node backend federation proof did not emit its report',
      { reportPath: resolvedReportPath },
    );
  }
  /** @type {unknown} */
  const report = JSON.parse(fs.readFileSync(resolvedReportPath, 'utf8'));
  if (
    !isRecord(report) ||
    report['status'] !== 'pass' ||
    !Array.isArray(report['results'])
  ) {
    throw new BrowserSmokeError(
      'Node backend federation proof report did not pass',
      {
        reportPath: resolvedReportPath,
        status: isRecord(report) ? report['status'] : undefined,
      },
    );
  }
  /** @type {Map<string, Record<string, unknown>>} */
  const expectedByApp = new Map();
  if (expectedArtifacts !== undefined) {
    if (report['schemaVersion'] !== 1 || report['target'] !== '.output') {
      throw new BrowserSmokeError(
        'Node backend federation proof report must use schema 1 and final .output artifacts',
        { reportPath: resolvedReportPath },
      );
    }
    if (!Array.isArray(expectedArtifacts) || expectedArtifacts.length === 0) {
      throw new BrowserSmokeError(
        'Node backend federation proof requires current artifact evidence',
      );
    }
    for (const expected of expectedArtifacts) {
      if (
        !isRecord(expected) ||
        typeof expected['appId'] !== 'string' ||
        expected['appId'] === '' ||
        expected['appId'] !== expected['appId'].trim() ||
        expectedByApp.has(expected['appId'])
      ) {
        throw new BrowserSmokeError(
          'Node backend federation proof expected artifacts must have unique appIds',
        );
      }
      expectedByApp.set(expected['appId'], expected);
    }
    if (report['results'].length !== expectedByApp.size) {
      throw new BrowserSmokeError(
        'Node backend federation proof report must exactly cover current artifacts',
      );
    }
  }
  const seen = new Set();
  /** @type {unknown[]} */
  const results = report['results'];
  return results.map(item => {
    const validation = validateNodeBackendFederationProofResult(item);
    if (!isRecord(item))
      throw new BrowserSmokeError(
        'Node backend federation proof result failed or has duplicate or unexpected appId',
        { failures: validation.failures },
      );
    if (expectedArtifacts !== undefined) {
      const expected =
        typeof item['appId'] === 'string'
          ? expectedByApp.get(item['appId'])
          : undefined;
      if (!validation.ok || expected === undefined || seen.has(item['appId'])) {
        throw new BrowserSmokeError(
          'Node backend federation proof result failed or has duplicate or unexpected appId',
          { appId: item['appId'], failures: validation.failures },
        );
      }
      seen.add(item['appId']);
      const envelope = item['releaseEnvelope'];
      const boundary = item['versionBoundary'];
      const identity = expected['identity'];
      if (
        !isRecord(envelope) ||
        !isRecord(boundary) ||
        envelope['path'] !== expected['envelopePath'] ||
        envelope['envelopeDigest'] !== expected['envelopeDigest'] ||
        envelope['target'] !== 'node' ||
        !isRecord(identity) ||
        ['buildMarker', 'releaseVersion', 'sourceRevision'].some(
          key =>
            typeof identity[key] !== 'string' || identity[key].trim() === '',
        ) ||
        boundary['buildVersion'] !== identity['buildMarker'] ||
        boundary['version'] !== identity['releaseVersion'] ||
        boundary['sourceRevision'] !== identity['sourceRevision'] ||
        (identity['unitId'] !== undefined &&
          boundary['unitId'] !== identity['unitId']) ||
        (identity['packageName'] !== undefined &&
          boundary['packageName'] !== identity['packageName'])
      ) {
        throw new BrowserSmokeError(
          'Node backend federation proof result does not match current artifact identity',
          { appId: item['appId'] },
        );
      }
      // The current verified envelope digest also binds its optional UI identity,
      // renderer profile and router bindings. The public proof has no separate UI field.
    }
    return {
      appId: item['appId'],
      containerEntry: item['containerEntry'],
      failures: validation.failures,
      manifestUrl: item['manifestUrl'],
      remoteName: item['remoteName'],
      runtimeEntry: item['runtimeEntry'],
      smokeCheckCount: Array.isArray(item['smokeChecks'])
        ? item['smokeChecks'].length
        : 0,
      status: validation.ok ? 'pass' : 'fail',
      type: 'backend-federation-network',
    };
  });
}

/**
 * @typedef {import('node:child_process').SpawnSyncReturns<string>} ProofProcess
 * @typedef {(command:string, args:string[], options:{cwd:string, encoding:'utf8', env:NodeJS.ProcessEnv, maxBuffer:number}) => Pick<ProofProcess,'status'> & Partial<Pick<ProofProcess,'stdout'|'stderr'|'signal'>>} SpawnProof
 * @param {ProofOptions & {artifactDir:string,processEnv?:NodeJS.ProcessEnv|undefined,spawnSyncImpl?:SpawnProof}} options
 */
function runNodeBackendFederationProof({
  artifactDir,
  projectDir,
  expectedArtifacts,
  processEnv = process.env,
  spawnSyncImpl = spawnSync,
}) {
  const result = spawnSyncImpl('pnpm', ['run', 'node:proof'], {
    cwd: projectDir,
    encoding: 'utf8',
    env: {
      ...processEnv,
      // The browser smoke harness already owns and has health-checked these
      // exact final Node processes. Ask the generated proof to consume them
      // instead of racing a second process set for the same ports.
      ULTRAMODERN_NODE_PROOF_SERVER_MODE: 'existing',
    },
    maxBuffer: 16 * 1024 * 1024,
  });
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(
    path.join(artifactDir, 'node-backend-federation-proof.log'),
    `${result.stdout ?? ''}${result.stderr ?? ''}`,
  );
  if (result.status !== 0) {
    throw new BrowserSmokeError('Node backend federation proof failed', {
      exitCode: result.status,
      signal: result.signal,
    });
  }
  return readNodeBackendFederationProof({ projectDir, expectedArtifacts });
}

export { readNodeBackendFederationProof, runNodeBackendFederationProof };
