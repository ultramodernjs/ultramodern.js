#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION,
  SHELL_RELEASE_ENVELOPE_KIND,
} from '../../packages/solutions/app-tools-extensions/src/release-envelope/contract.mjs';
import {
  assertReleaseEnvelopeRendererBinding,
  assertRendererReleaseArtifactBinding,
} from '../ultramodern-publish/lib/renderer-release-binding.mjs';
import {
  assertLocalPortsAvailable,
  startServer,
  startWorkerdProof,
} from './browser-smoke/bootstrap.mjs';
import {
  isBrowserProducer,
  readSmokeContract,
} from './browser-smoke/contract.mjs';
import {
  extractUiMarker,
  fetchText,
  joinUrl,
  parseMaybeJson,
  waitForTarget,
} from './browser-smoke/http-validate.mjs';
import { boundFailureEvidence } from './browser-smoke/log-tail.mjs';
import { bindContractToExpectedReleaseIdentities } from './browser-smoke/runtime-evidence.mjs';
import {
  verifyBrowserPublication,
  verifyStagedDocuments,
} from './browser-smoke/staged-documents.mjs';
import {
  assertLocalTargetPorts,
  createSmokeTargets,
  orderTargetsForLocalStartup,
} from './browser-smoke/targets.mjs';
import { canonicalSerialize, digestCanonical } from './canonical-digest.mjs';
import {
  releaseIdentityCoherence,
  rendererReleaseCoherence,
} from './published-create-proof/acceptance-contract.mjs';

/**
 * @typedef {import('./published-create-proof/process.mjs').EnvOverrides} EnvOverrides
 * @typedef {ReturnType<typeof assertIdentity>} Identity
 * @typedef {ReturnType<typeof readAndVerifyReleaseArtifact>} Artifact
 * @typedef {{expectedAppId?: string, expectedRendererIdentity?: unknown, expectedRendererProfile?: unknown, forbiddenIdentity?: Identity | undefined}} EnvelopeOptions
 * @typedef {'shell'|'changed'|'sibling'} Role
 * @typedef {Record<Role,string>} AppIds
 * @typedef {ReturnType<typeof readTopologyApps>} Apps
 * @typedef {ReturnType<typeof captureAppOutput>} Snapshot
 * @typedef {Record<string, Snapshot>} Snapshots
 * @typedef {{baseline:string,changed:string}} Revisions
 * @typedef {{baselineRevision:string,changedRevision:string,changedAppId:string}} RevisionSelection
 * @typedef {{expectedApiValue:string,expectedUiValue:string,identity:Identity}} Expectations
 * @typedef {Expectations & {apps:Apps, artifactDir:string,baselineRevision:string,changedRevision:string,processEnv:NodeJS.ProcessEnv,workspace:string}} ServedInput
 * @typedef {ReturnType<typeof smokeTargets>[number]} SmokeTarget
 * @typedef {{server:ReturnType<typeof startServer>,target:SmokeTarget}} ServerRecord
 * @typedef {{env?:NodeJS.ProcessEnv|undefined,allowedExitCodes?:number[]|undefined}} ProcessOptions
 * @typedef {(command:string,args:string[],options:{cwd:string,env:NodeJS.ProcessEnv})=>void} BuildRunner
 * @typedef {Awaited<ReturnType<typeof proveOperationalTarget>>} TargetProof
 */
const EVIDENCE_SCHEMA_VERSION = 1;
const ENVELOPE_RELATIVE_PATH = 'release/microvertical-release-envelope.json';
const IDENTITY_CARRIERS_RELATIVE_PATH =
  'release/microvertical-release-identity-carriers.json';
const IDENTITY_CARRIERS_KIND = 'ultramodern-release-identity-carriers';
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SOURCE_REVISION_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SURFACE_NAMES = /** @type {const} */ ([
  'uiClient',
  'ssr',
  'apiBackend',
  'backendFederation',
]);
const WIDGET_EXPOSE = './Widget';

/** @param {string | Uint8Array} bytes */
function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @param {string} label */
function assertRecord(value, label) {
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value;
}

/** @param {object} value
 * @param {string[]} expected
 * @param {string} label */
function assertExactKeys(value, expected, label) {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (canonicalSerialize(actual) !== canonicalSerialize(sortedExpected)) {
    throw new Error(
      `${label} must contain exactly ${sortedExpected.join(', ')}; received ${actual.join(', ')}.`,
    );
  }
}

/** @param {unknown} value
 * @param {string} label */
function assertNonEmptyString(value, label) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value !== value.trim()
  ) {
    throw new Error(`${label} must be a non-empty trimmed string.`);
  }
  return value;
}

/** @param {unknown} value
 * @param {string} label */
function normalizeLogicalPath(value, label) {
  const logicalPath = assertNonEmptyString(value, label);
  if (
    logicalPath.includes('\\') ||
    path.posix.isAbsolute(logicalPath) ||
    path.posix.normalize(logicalPath) !== logicalPath ||
    logicalPath === '.' ||
    logicalPath.split('/').some(segment => segment === '.' || segment === '..')
  ) {
    throw new Error(`${label} must be a normalized relative POSIX path.`);
  }
  return logicalPath;
}

/** @param {string} root
 * @param {string} candidate */
function isPathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

/** @param {string} root
 * @param {string} logicalPath
 * @param {string} label */
function resolveContainedPath(root, logicalPath, label) {
  const absoluteRoot = fs.realpathSync(root);
  const lexicalPath = path.resolve(
    absoluteRoot,
    ...normalizeLogicalPath(logicalPath, label).split('/'),
  );
  if (!isPathInside(absoluteRoot, lexicalPath) || !fs.existsSync(lexicalPath)) {
    throw new Error(`${label} does not resolve to an existing contained file.`);
  }
  const realPath = fs.realpathSync(lexicalPath);
  if (
    !isPathInside(absoluteRoot, realPath) ||
    !fs.statSync(realPath).isFile()
  ) {
    throw new Error(`${label} must resolve to a contained regular file.`);
  }
  return realPath;
}

/** @param {string} outputRoot
 * @param {unknown} value
 * @param {number} index */
function readAndVerifyReleaseArtifact(outputRoot, value, index) {
  const label = `envelope.artifacts[${index}]`;
  const artifact = assertRecord(value, label);
  const kind = assertNonEmptyString(artifact['kind'], `${label}.kind`);
  const expectedKeys =
    kind === 'file'
      ? ['kind', 'logicalPath', 'runtime', 'byteLength', 'sha256']
      : kind === 'symbolic-link'
        ? [
            'kind',
            'logicalPath',
            'runtime',
            'linkTarget',
            'targetKind',
            'targetLogicalPath',
          ]
        : undefined;
  if (expectedKeys === undefined) {
    throw new Error(`${label}.kind must be "file" or "symbolic-link".`);
  }
  assertExactKeys(artifact, expectedKeys, label);

  const logicalPath = normalizeLogicalPath(
    artifact['logicalPath'],
    `${label}.logicalPath`,
  );
  const runtime = assertNonEmptyString(artifact['runtime'], `${label}.runtime`);
  const realRoot = fs.realpathSync(outputRoot);
  const lexicalPath = path.resolve(realRoot, ...logicalPath.split('/'));
  if (!isPathInside(realRoot, lexicalPath)) {
    throw new Error(`${label}.logicalPath resolves outside artifactRoot.`);
  }
  let lexicalStat;
  try {
    lexicalStat = fs.lstatSync(lexicalPath);
  } catch {
    throw new Error(`${label}.logicalPath does not exist.`);
  }

  if (kind === 'file') {
    if (lexicalStat.isSymbolicLink() || !lexicalStat.isFile()) {
      throw new Error(
        `File artifact "${logicalPath}" must be a non-symlink regular file.`,
      );
    }
    let ancestor = realRoot;
    for (const segment of logicalPath.split('/').slice(0, -1)) {
      ancestor = path.join(ancestor, segment);
      if (fs.lstatSync(ancestor).isSymbolicLink()) {
        throw new Error(
          `File artifact "${logicalPath}" has a symbolic-link ancestor.`,
        );
      }
    }
    const realPath = fs.realpathSync(lexicalPath);
    if (!isPathInside(realRoot, realPath)) {
      throw new Error(`File artifact "${logicalPath}" escapes artifactRoot.`);
    }
    const byteLength = artifact['byteLength'];
    if (
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0
    ) {
      throw new Error(`${label}.byteLength must be a non-negative integer.`);
    }
    const artifactDigest = assertNonEmptyString(
      artifact['sha256'],
      `${label}.sha256`,
    );
    if (!SHA256_PATTERN.test(artifactDigest)) {
      throw new Error(`${label}.sha256 must be a lowercase SHA-256 digest.`);
    }
    const bytes = fs.readFileSync(lexicalPath);
    if (bytes.byteLength !== byteLength || sha256(bytes) !== artifactDigest) {
      throw new Error(
        `Artifact "${logicalPath}" digest does not match final bytes.`,
      );
    }
    return {
      kind,
      logicalPath,
      runtime,
      byteLength,
      sha256: artifactDigest,
    };
  }

  if (!lexicalStat.isSymbolicLink()) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" must remain a symbolic link.`,
    );
  }
  if (
    typeof artifact['linkTarget'] !== 'string' ||
    artifact['linkTarget'].length === 0
  ) {
    throw new Error(`${label}.linkTarget must be a non-empty string.`);
  }
  const linkTarget = fs.readlinkSync(lexicalPath);
  if (linkTarget !== artifact['linkTarget']) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" linkTarget does not match final output.`,
    );
  }
  const targetKind =
    artifact['targetKind'] === 'file' || artifact['targetKind'] === 'directory'
      ? artifact['targetKind']
      : undefined;
  if (targetKind === undefined) {
    throw new Error(`${label}.targetKind must be "file" or "directory".`);
  }
  const targetLogicalPath = normalizeLogicalPath(
    artifact['targetLogicalPath'],
    `${label}.targetLogicalPath`,
  );
  let realTarget;
  try {
    realTarget = fs.realpathSync(lexicalPath);
  } catch {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" cannot be resolved.`,
    );
  }
  if (!isPathInside(realRoot, realTarget)) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" resolves outside artifactRoot.`,
    );
  }
  const actualTargetLogicalPath = path
    .relative(realRoot, realTarget)
    .split(path.sep)
    .join('/');
  if (actualTargetLogicalPath !== targetLogicalPath) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" targetLogicalPath does not match final output.`,
    );
  }
  if (
    actualTargetLogicalPath === 'release' ||
    actualTargetLogicalPath.startsWith('release/')
  ) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" targets private release metadata.`,
    );
  }
  const targetStat = fs.statSync(realTarget);
  const actualTargetKind = targetStat.isFile()
    ? 'file'
    : targetStat.isDirectory()
      ? 'directory'
      : undefined;
  if (actualTargetKind !== targetKind) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" targetKind does not match final output.`,
    );
  }
  const realParent = fs.realpathSync(path.dirname(lexicalPath));
  if (!isPathInside(realRoot, realParent)) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" is stored outside artifactRoot.`,
    );
  }
  if (targetKind === 'directory' && isPathInside(realTarget, realParent)) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" targets an ancestor directory.`,
    );
  }
  return {
    kind,
    logicalPath,
    runtime,
    linkTarget: artifact['linkTarget'],
    targetKind,
    targetLogicalPath,
  };
}

/** @param {string} root */
function createTreeSnapshot(root) {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Expected final output directory at ${root}.`);
  }
  /** @type {{path:string,type:'file'|'symlink',byteLength:number,sha256:string,target?:string}[]} */
  const entries = [];
  /** @param {string} directory */
  const visit = (directory, prefix = '') => {
    const names = fs
      .readdirSync(directory)
      .sort((left, right) => left.localeCompare(right));
    for (const name of names) {
      const absolutePath = path.join(directory, name);
      const relativePath = prefix !== '' ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(absolutePath);
      if (stat.isDirectory()) {
        visit(absolutePath, relativePath);
      } else if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(absolutePath);
        const bytes = Buffer.from(target, 'utf8');
        entries.push({
          path: relativePath,
          type: 'symlink',
          byteLength: bytes.byteLength,
          sha256: sha256(bytes),
          target,
        });
      } else if (stat.isFile()) {
        const bytes = fs.readFileSync(absolutePath);
        entries.push({
          path: relativePath,
          type: 'file',
          byteLength: bytes.byteLength,
          sha256: sha256(bytes),
        });
      } else {
        throw new Error(
          `Unsupported final output entry type at ${absolutePath}.`,
        );
      }
    }
  };
  visit(root);
  if (entries.length === 0) {
    throw new Error(`Final output directory is empty: ${root}.`);
  }
  return {
    entryCount: entries.length,
    entries,
    treeDigest: digestCanonical(entries),
  };
}

/** @param {unknown} value */
function assertIdentity(value, label = 'envelope.identity') {
  const identity = assertRecord(value, label);
  assertExactKeys(
    identity,
    ['unitId', 'buildMarker', 'sourceRevision', 'releaseVersion'],
    label,
  );
  const sourceRevision = assertNonEmptyString(
    identity['sourceRevision'],
    `${label}.sourceRevision`,
  );
  if (!SOURCE_REVISION_PATTERN.test(sourceRevision)) {
    throw new Error(
      `${label}.sourceRevision must be an exact lowercase Git object ID.`,
    );
  }
  return {
    unitId: assertNonEmptyString(identity['unitId'], `${label}.unitId`),
    buildMarker: assertNonEmptyString(
      identity['buildMarker'],
      `${label}.buildMarker`,
    ),
    sourceRevision,
    releaseVersion: assertNonEmptyString(
      identity['releaseVersion'],
      `${label}.releaseVersion`,
    ),
  };
}

/** @param {unknown} paths
 * @param {string} label */
function assertSortedUniquePaths(paths, label, allowEmpty = false) {
  if (!Array.isArray(paths) || (!allowEmpty && paths.length === 0)) {
    throw new Error(`${label} must contain at least one artifact path.`);
  }
  const normalized = paths.map((item, index) =>
    normalizeLogicalPath(item, `${label}[${index}]`),
  );
  const sorted = [...normalized].sort((left, right) =>
    left.localeCompare(right),
  );
  if (canonicalSerialize(normalized) !== canonicalSerialize(sorted)) {
    throw new Error(`${label} must be sorted.`);
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`${label} must not contain duplicate paths.`);
  }
  return normalized;
}

/** @param {{artifactByPath:Map<string,Artifact>,identity:Identity,options:EnvelopeOptions,outputRoot:string,documentPaths:Set<string>,surfacePaths:Record<string,string[]>}} input */
function readAndVerifyIdentityCarriers({
  artifactByPath,
  identity,
  options,
  outputRoot,
  documentPaths,
  surfacePaths,
}) {
  const metadataArtifact = artifactByPath.get(IDENTITY_CARRIERS_RELATIVE_PATH);
  if (metadataArtifact === undefined || metadataArtifact.kind !== 'file') {
    throw new Error(
      `Release envelope must bind ${IDENTITY_CARRIERS_RELATIVE_PATH} as a file artifact.`,
    );
  }
  const metadata = assertRecord(
    JSON.parse(
      fs.readFileSync(
        resolveContainedPath(
          outputRoot,
          IDENTITY_CARRIERS_RELATIVE_PATH,
          'release identity carrier metadata',
        ),
        'utf8',
      ),
    ),
    'release identity carrier metadata',
  );
  assertExactKeys(
    metadata,
    ['schemaVersion', 'kind', 'identity', 'carriers'],
    'release identity carrier metadata',
  );
  if (
    metadata['schemaVersion'] !== 1 ||
    metadata['kind'] !== IDENTITY_CARRIERS_KIND
  ) {
    throw new Error('Release identity carrier metadata schema is invalid.');
  }
  const metadataIdentity = assertIdentity(
    metadata['identity'],
    'release identity carrier metadata.identity',
  );
  if (canonicalSerialize(metadataIdentity) !== canonicalSerialize(identity)) {
    throw new Error(
      'Release identity carrier metadata does not match the release envelope identity.',
    );
  }
  if (
    options.forbiddenIdentity !== undefined &&
    metadataIdentity.buildMarker === options.forbiddenIdentity.buildMarker &&
    metadataIdentity.sourceRevision === options.forbiddenIdentity.sourceRevision
  ) {
    throw new Error(
      'Release identity carrier metadata retains the prior release identity.',
    );
  }
  if (
    !Array.isArray(metadata['carriers']) ||
    metadata['carriers'].length === 0
  ) {
    throw new Error(
      'Release identity carrier metadata must declare at least one carrier.',
    );
  }

  const carriers = metadata['carriers'].map((value, index) => {
    const label = `release identity carrier metadata.carriers[${index}]`;
    const carrier = assertRecord(value, label);
    assertExactKeys(
      carrier,
      ['logicalPath', 'byteLength', 'sha256', 'surfaces'],
      label,
    );
    const logicalPath = normalizeLogicalPath(
      carrier['logicalPath'],
      `${label}.logicalPath`,
    );
    const byteLength = carrier['byteLength'];
    if (
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0
    ) {
      throw new Error(`${label}.byteLength must be a non-negative integer.`);
    }
    const artifactDigest = assertNonEmptyString(
      carrier['sha256'],
      `${label}.sha256`,
    );
    if (!SHA256_PATTERN.test(artifactDigest)) {
      throw new Error(`${label}.sha256 must be a lowercase SHA-256 digest.`);
    }
    if (
      !Array.isArray(carrier['surfaces']) ||
      carrier['surfaces'].length === 0
    ) {
      throw new Error(`${label}.surfaces must be a non-empty array.`);
    }
    const surfaces = carrier['surfaces'].map((surface, surfaceIndex) => {
      const parsed = assertNonEmptyString(
        surface,
        `${label}.surfaces[${surfaceIndex}]`,
      );
      if (!SURFACE_NAMES.some(name => name === parsed)) {
        throw new Error(
          `${label}.surfaces contains unknown surface ${parsed}.`,
        );
      }
      return parsed;
    });
    const sortedSurfaces = [...surfaces].sort((left, right) =>
      left.localeCompare(right),
    );
    if (
      new Set(surfaces).size !== surfaces.length ||
      canonicalSerialize(surfaces) !== canonicalSerialize(sortedSurfaces)
    ) {
      throw new Error(`${label}.surfaces must be sorted and unique.`);
    }
    const artifact = artifactByPath.get(logicalPath);
    if (
      artifact === undefined ||
      artifact.kind !== 'file' ||
      artifact.byteLength !== byteLength ||
      artifact.sha256 !== artifactDigest
    ) {
      throw new Error(
        `Release identity carrier "${logicalPath}" is not bound to the exact envelope artifact bytes.`,
      );
    }
    return {
      byteLength,
      logicalPath,
      sha256: artifactDigest,
      surfaces,
    };
  });
  const carrierPaths = carriers.map(carrier => carrier.logicalPath);
  const sortedCarrierPaths = [...carrierPaths].sort((left, right) =>
    left.localeCompare(right),
  );
  if (
    new Set(carrierPaths).size !== carrierPaths.length ||
    canonicalSerialize(carrierPaths) !== canonicalSerialize(sortedCarrierPaths)
  ) {
    throw new Error(
      'Release identity carrier metadata paths must be sorted and unique.',
    );
  }

  return Object.fromEntries(
    Object.entries(surfacePaths).map(([surfaceName, paths]) => {
      const surfaceCarriers = carriers.filter(carrier =>
        carrier.surfaces.includes(surfaceName),
      );
      const requiredPaths = paths.filter(logicalPath => {
        if (
          surfaceName === 'backendFederation' ||
          (surfaceName === 'uiClient' && documentPaths.has(logicalPath))
        ) {
          return true;
        }
        if (!/\.(?:c|m)?js$/u.test(logicalPath)) {
          return false;
        }
        return !(
          surfaceName === 'ssr' &&
          (logicalPath === 'index.js' || logicalPath === 'server/index.mjs')
        );
      });
      if (
        (paths.length > 0 && requiredPaths.length === 0) ||
        !requiredPaths.every(logicalPath =>
          surfaceCarriers.some(carrier => carrier.logicalPath === logicalPath),
        ) ||
        !surfaceCarriers.every(carrier =>
          requiredPaths.includes(carrier.logicalPath),
        )
      ) {
        throw new Error(
          `${surfaceName} carrier metadata does not exactly cover its executable release artifacts.`,
        );
      }
      return [surfaceName, surfaceCarriers];
    }),
  );
}

/** @param {string} outputRoot
 * @param {string} expectedTarget
 * @param {EnvelopeOptions} options */
function readAndVerifyEnvelope(outputRoot, expectedTarget, options = {}) {
  const envelopePath = path.join(outputRoot, ENVELOPE_RELATIVE_PATH);
  if (!fs.existsSync(envelopePath)) {
    return undefined;
  }
  const envelopeBytes = fs.readFileSync(envelopePath);
  const envelope = assertRecord(
    JSON.parse(envelopeBytes.toString('utf8')),
    'envelope',
  );
  const rendererOptions = {
    label: 'envelope',
    expectedAppId: options.expectedAppId,
    expectedRendererIdentity: options.expectedRendererIdentity,
    expectedRendererProfile: options.expectedRendererProfile,
  };
  const ui = assertReleaseEnvelopeRendererBinding(envelope, rendererOptions);
  if (envelope['target'] !== expectedTarget) {
    throw new Error(
      `Expected ${expectedTarget} release envelope; received ${String(envelope['target'])}.`,
    );
  }
  const identity = assertIdentity(envelope['identity']);
  if (
    !Array.isArray(envelope['artifacts']) ||
    envelope['artifacts'].length === 0
  ) {
    throw new Error('envelope.artifacts must contain at least one artifact.');
  }
  const artifacts = envelope['artifacts'].map((value, index) =>
    readAndVerifyReleaseArtifact(outputRoot, value, index),
  );
  const artifactPaths = artifacts.map(artifact => artifact.logicalPath);
  const sortedArtifactPaths = [...artifactPaths].sort((left, right) =>
    left.localeCompare(right),
  );
  if (
    canonicalSerialize(artifactPaths) !==
      canonicalSerialize(sortedArtifactPaths) ||
    new Set(artifactPaths).size !== artifactPaths.length
  ) {
    throw new Error(
      'envelope.artifacts must have unique entries sorted by logicalPath.',
    );
  }

  const surfaces = assertRecord(envelope['surfaces'], 'envelope.surfaces');
  assertExactKeys(
    surfaces,
    [
      'uiClient',
      'ssr',
      'apiBackend',
      ...(Object.hasOwn(surfaces, 'staticDocuments')
        ? ['staticDocuments']
        : []),
      ...(Object.hasOwn(surfaces, 'backendFederation')
        ? ['backendFederation']
        : []),
    ],
    'envelope.surfaces',
  );
  const backendFederation = Object.hasOwn(surfaces, 'backendFederation')
    ? assertRecord(
        surfaces['backendFederation'],
        'envelope.surfaces.backendFederation',
      )
    : undefined;
  if (backendFederation !== undefined) {
    assertExactKeys(
      backendFederation,
      ['manifest', 'container'],
      'envelope.surfaces.backendFederation',
    );
  }
  const normalizedSurfaces = {
    ...(surfaces['staticDocuments'] === undefined
      ? {}
      : { staticDocuments: surfaces['staticDocuments'] }),
    uiClient: assertSortedUniquePaths(
      surfaces['uiClient'],
      'envelope.surfaces.uiClient',
      true,
    ),
    ssr: assertSortedUniquePaths(
      surfaces['ssr'],
      'envelope.surfaces.ssr',
      true,
    ),
    apiBackend: assertSortedUniquePaths(
      surfaces['apiBackend'],
      'envelope.surfaces.apiBackend',
      true,
    ),
    ...(backendFederation !== undefined
      ? {
          backendFederation: {
            manifest: normalizeLogicalPath(
              backendFederation['manifest'],
              'envelope.surfaces.backendFederation.manifest',
            ),
            container: normalizeLogicalPath(
              backendFederation['container'],
              'envelope.surfaces.backendFederation.container',
            ),
          },
        }
      : {}),
  };
  if (
    normalizedSurfaces.uiClient.length > 0 !==
    (normalizedSurfaces.ssr.length > 0 ||
      normalizedSurfaces.staticDocuments !== undefined)
  ) {
    throw new Error(
      'envelope.surfaces.uiClient and ssr must be declared together.',
    );
  }
  if (
    normalizedSurfaces.apiBackend.length === 0 &&
    (backendFederation !== undefined ||
      normalizedSurfaces.uiClient.length === 0)
  ) {
    throw new Error(
      'envelope.surfaces.apiBackend must contain at least one artifact path.',
    );
  }
  if (
    normalizedSurfaces.apiBackend.length > 0 &&
    envelope['kind'] !== SHELL_RELEASE_ENVELOPE_KIND &&
    backendFederation === undefined
  ) {
    throw new Error(
      'envelope.surfaces.backendFederation is required when API/backend is declared.',
    );
  }
  const artifactByPath = new Map(
    artifacts.map(artifact => [artifact.logicalPath, artifact]),
  );
  const surfacePaths = {
    uiClient: normalizedSurfaces.uiClient,
    ssr: normalizedSurfaces.ssr,
    apiBackend: normalizedSurfaces.apiBackend,
    backendFederation:
      normalizedSurfaces.backendFederation !== undefined
        ? [
            normalizedSurfaces.backendFederation.manifest,
            normalizedSurfaces.backendFederation.container,
          ]
        : [],
  };
  const { marker, documents } = verifyStagedDocuments({
    root: outputRoot,
    target: expectedTarget,
    identity,
    artifacts,
    surfaces: normalizedSurfaces,
    renderer: ui,
  });
  verifyBrowserPublication(outputRoot, expectedTarget, {
    artifacts,
    documents,
    surfaces: {
      uiClient: surfacePaths.uiClient,
      ...(marker !== undefined ? { staticDocuments: marker } : {}),
    },
  });
  if (
    marker === undefined &&
    surfacePaths.uiClient.length > 0 &&
    !surfacePaths.uiClient.some(file => /\.[cm]?js$/u.test(file))
  )
    throw new Error('Live UI must bind a compiled client module.');
  const carriersBySurface = readAndVerifyIdentityCarriers({
    documentPaths: new Set(documents.map(doc => doc.logicalPath)),
    artifactByPath,
    identity,
    options,
    outputRoot,
    surfacePaths,
  });
  /** @param {keyof typeof surfacePaths} surfaceName */
  function evidenceFor(surfaceName) {
    const paths = surfacePaths[surfaceName];
    const surfaceArtifacts = paths.map(logicalPath => {
      const artifact = artifactByPath.get(logicalPath);
      if (artifact === undefined) {
        throw new Error(
          `${surfaceName} references unbound artifact "${logicalPath}".`,
        );
      }
      if (artifact.kind !== 'file') {
        throw new Error(
          `${surfaceName} references symbolic-link artifact "${logicalPath}" instead of a file artifact.`,
        );
      }
      return artifact;
    });
    const compiledArtifacts = surfaceArtifacts.filter(artifact =>
      /\.(?:c|m)?js$/u.test(artifact.logicalPath),
    );
    const carriers = carriersBySurface[surfaceName];
    if (carriers === undefined)
      throw new Error(`Missing ${surfaceName} carrier evidence.`);
    const carrierPaths = carriers.map(carrier => carrier.logicalPath);
    return {
      artifactCount: surfaceArtifacts.length,
      artifacts: surfaceArtifacts,
      carrierPaths,
      compiledArtifactCount: compiledArtifacts.length,
      digest: digestCanonical(surfaceArtifacts),
      identity,
    };
  }

  const surfaceEvidence = {
    ...(marker !== undefined ? { staticDocuments: marker } : {}),
    uiClient: evidenceFor('uiClient'),
    ssr: evidenceFor('ssr'),
    apiBackend: evidenceFor('apiBackend'),
    backendFederation: evidenceFor('backendFederation'),
  };
  const payload = {
    schemaVersion: envelope['schemaVersion'],
    kind: envelope['kind'],
    target: envelope['target'],
    identity,
    ...(ui !== undefined ? { ui } : {}),
    artifacts,
    surfaces: normalizedSurfaces,
  };
  const envelopeDigest = assertNonEmptyString(
    envelope['envelopeDigest'],
    'envelope.envelopeDigest',
  );
  if (
    !SHA256_PATTERN.test(envelopeDigest) ||
    digestCanonical(payload) !== envelopeDigest
  ) {
    throw new Error(
      'envelope.envelopeDigest does not match the canonical payload.',
    );
  }
  const buildCarriers = artifacts.filter(artifact =>
    ['ultramodern-build.json', 'public/ultramodern-build.json'].includes(
      artifact.logicalPath,
    ),
  );
  if (buildCarriers.length === 0) {
    throw new Error('envelope must bind an immutable build artifact.');
  }
  for (const artifact of buildCarriers) {
    if (
      artifact.kind !== 'file' ||
      artifact.runtime !== 'release-identity-metadata'
    ) {
      throw new Error(
        `Immutable build artifact "${artifact.logicalPath}" must be release-identity-metadata file evidence.`,
      );
    }
    const bindingOptions = {
      label: artifact.logicalPath,
      expectedAppId: options.expectedAppId,
    };
    assertRendererReleaseArtifactBinding(
      envelope,
      JSON.parse(
        fs.readFileSync(
          resolveContainedPath(
            outputRoot,
            artifact.logicalPath,
            artifact.logicalPath,
          ),
          'utf8',
        ),
      ),
      bindingOptions,
    );
  }
  return {
    artifactCount: artifacts.length,
    artifacts,
    envelopeDigest,
    envelopeFile: {
      byteLength: envelopeBytes.byteLength,
      sha256: sha256(envelopeBytes),
    },
    identity,
    ...(ui !== undefined ? { ui } : {}),
    surfaces: surfaceEvidence,
    target: expectedTarget,
  };
}

/** @param {string} workspace
 * @param {Apps[Role]} app
 * @param {string} target
 * @param {Identity|undefined} forbiddenIdentity */
function captureAppOutput(workspace, app, target, forbiddenIdentity) {
  const outputRoot = path.join(workspace, app.path, '.output', target);
  const tree = createTreeSnapshot(outputRoot);
  const envelope = readAndVerifyEnvelope(outputRoot, target, {
    expectedAppId: app.id,
    forbiddenIdentity,
  });
  if (app.kind === 'vertical' && envelope === undefined) {
    throw new Error(
      `Full-stack MicroVertical ${app.id} is missing ${ENVELOPE_RELATIVE_PATH}.`,
    );
  }
  return {
    app: {
      id: app.id,
      kind: app.kind,
      package: app.package,
      path: app.path,
    },
    artifactRoot: path
      .relative(workspace, outputRoot)
      .split(path.sep)
      .join('/'),
    envelope: envelope ?? { present: /** @type {const} */ (false) },
    tree,
  };
}

/** @param {Snapshot} output
 * @param {string} revision
 * @param {string} label */
function assertIdentityAtRevision(output, revision, label) {
  if ('present' in output.envelope) {
    return;
  }
  if (output.envelope.identity.sourceRevision !== revision) {
    throw new Error(
      `${label} sourceRevision must be ${revision}; received ${output.envelope.identity.sourceRevision}.`,
    );
  }
}

/** @param {Snapshot} before
 * @param {Snapshot} after
 * @param {string} label */
function assertByteIdentical(before, after, label) {
  if (
    canonicalSerialize(before.tree.entries) !==
    canonicalSerialize(after.tree.entries)
  ) {
    throw new Error(`${label} final output bytes changed unexpectedly.`);
  }
  const beforeEnvelope = before.envelope;
  const afterEnvelope = after.envelope;
  if ('present' in beforeEnvelope !== 'present' in afterEnvelope) {
    throw new Error(`${label} release-envelope presence changed unexpectedly.`);
  }
  if (
    !('present' in beforeEnvelope) &&
    !('present' in afterEnvelope) &&
    (beforeEnvelope.envelopeFile.sha256 !== afterEnvelope.envelopeFile.sha256 ||
      beforeEnvelope.envelopeDigest !== afterEnvelope.envelopeDigest)
  ) {
    throw new Error(`${label} release envelope changed unexpectedly.`);
  }
  return {
    byteIdentical: true,
    envelopeIdentical: true,
    treeDigest: before.tree.treeDigest,
    ...('present' in beforeEnvelope
      ? {}
      : { envelopeDigest: beforeEnvelope.envelopeDigest }),
  };
}

/** @param {Snapshot} before
 * @param {Snapshot} after
 * @param {Revisions} revisions
 * @param {string} label */
function assertChangedVerticalRotated(before, after, revisions, label) {
  const beforeEnvelope = before.envelope;
  const afterEnvelope = after.envelope;
  if ('present' in beforeEnvelope || 'present' in afterEnvelope) {
    throw new Error(`${label} must have release envelopes in both builds.`);
  }
  if (before.tree.treeDigest === after.tree.treeDigest) {
    throw new Error(`${label} final output did not change.`);
  }
  if (
    beforeEnvelope.identity.sourceRevision !== revisions.baseline ||
    afterEnvelope.identity.sourceRevision !== revisions.changed
  ) {
    throw new Error(`${label} did not move exactly from C0 to C1.`);
  }
  if (
    beforeEnvelope.identity.buildMarker === afterEnvelope.identity.buildMarker
  ) {
    throw new Error(`${label} buildMarker did not rotate.`);
  }
  for (const field of /** @type {const} */ (['unitId', 'releaseVersion'])) {
    if (beforeEnvelope.identity[field] !== afterEnvelope.identity[field]) {
      throw new Error(`${label} identity.${field} changed unexpectedly.`);
    }
  }
  /** @type {Record<string,{changed:boolean,beforeDigest:string,afterDigest:string,carrierPaths:string[]}>} */
  const surfaces = {};
  for (const surfaceName of SURFACE_NAMES) {
    const beforeSurface = beforeEnvelope.surfaces[surfaceName];
    const afterSurface = afterEnvelope.surfaces[surfaceName];
    if (beforeSurface.digest === afterSurface.digest) {
      throw new Error(`${label} ${surfaceName} surface did not rotate.`);
    }
    if (
      canonicalSerialize(afterSurface.identity) !==
      canonicalSerialize(afterEnvelope.identity)
    ) {
      throw new Error(
        `${label} ${surfaceName} has mixed release identity evidence.`,
      );
    }
    surfaces[surfaceName] = {
      changed: true,
      beforeDigest: beforeSurface.digest,
      afterDigest: afterSurface.digest,
      carrierPaths: afterSurface.carrierPaths,
    };
  }
  return {
    changed: true,
    beforeTreeDigest: before.tree.treeDigest,
    afterTreeDigest: after.tree.treeDigest,
    beforeIdentity: beforeEnvelope.identity,
    afterIdentity: afterEnvelope.identity,
    ...(beforeEnvelope.ui !== undefined ? { beforeUi: beforeEnvelope.ui } : {}),
    ...(afterEnvelope.ui !== undefined ? { afterUi: afterEnvelope.ui } : {}),
    surfaces,
  };
}

/** @param {Snapshots} snapshots @param {string} id */
function requiredSnapshot(snapshots, id) {
  const snapshot = snapshots[id];
  if (snapshot === undefined)
    throw new Error(`Missing output snapshot for ${id}.`);
  return snapshot;
}

/** @param {{target:string,baseline:Snapshots,changed:Snapshots,apps:Apps,revisions:Revisions}} input */
function compareTargetSnapshots({
  target,
  baseline,
  changed,
  apps,
  revisions,
}) {
  for (const app of Object.values(apps)) {
    assertIdentityAtRevision(
      requiredSnapshot(baseline, app.id),
      revisions.baseline,
      `${target} C0 ${app.id}`,
    );
  }
  assertIdentityAtRevision(
    requiredSnapshot(changed, apps.changed.id),
    revisions.changed,
    `${target} C1 ${apps.changed.id}`,
  );
  return {
    target,
    changed: assertChangedVerticalRotated(
      requiredSnapshot(baseline, apps.changed.id),
      requiredSnapshot(changed, apps.changed.id),
      revisions,
      `${target} ${apps.changed.id}`,
    ),
    shell: assertByteIdentical(
      requiredSnapshot(baseline, apps.shell.id),
      requiredSnapshot(changed, apps.shell.id),
      `${target} ${apps.shell.id}`,
    ),
    sibling: assertByteIdentical(
      requiredSnapshot(baseline, apps.sibling.id),
      requiredSnapshot(changed, apps.sibling.id),
      `${target} ${apps.sibling.id}`,
    ),
  };
}

/** @param {Pick<Snapshot,'envelope'>} nodeChanged
 * @param {Pick<Snapshot,'envelope'>} cloudflareChanged */
function assertCrossTargetIdentity(nodeChanged, cloudflareChanged) {
  if (
    'present' in nodeChanged.envelope ||
    'present' in cloudflareChanged.envelope
  )
    throw new Error('Changed MicroVertical must have both release envelopes.');
  const nodeStatic = nodeChanged.envelope.surfaces.staticDocuments;
  const cloudflareStatic = cloudflareChanged.envelope.surfaces.staticDocuments;
  if (
    canonicalSerialize(nodeStatic?.documents ?? null) !==
      canonicalSerialize(cloudflareStatic?.documents ?? null) ||
    nodeStatic?.producer !== cloudflareStatic?.producer ||
    nodeStatic?.consumer !== cloudflareStatic?.consumer
  )
    throw new Error(
      'Node and Cloudflare static document declarations do not match.',
    );
  const nodeIdentity = nodeChanged.envelope.identity;
  const cloudflareIdentity = cloudflareChanged.envelope.identity;
  const identity = releaseIdentityCoherence(nodeIdentity);
  const renderer = rendererReleaseCoherence(nodeChanged.envelope.ui);
  if (
    canonicalSerialize(identity) !==
      canonicalSerialize(releaseIdentityCoherence(cloudflareIdentity)) ||
    canonicalSerialize(renderer) !==
      canonicalSerialize(
        rendererReleaseCoherence(cloudflareChanged.envelope.ui),
      )
  ) {
    throw new Error(
      'Changed MicroVertical Node and Cloudflare identities do not match.',
    );
  }
  return {
    equal: true,
    identity,
    ...(renderer !== undefined ? { renderer } : {}),
    nodeIdentity,
    cloudflareIdentity,
    nodeEnvelopeDigest: nodeChanged.envelope.envelopeDigest,
    cloudflareEnvelopeDigest: cloudflareChanged.envelope.envelopeDigest,
  };
}

/** @param {string} html */
function visibleHtmlText(html) {
  return html
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** @param {unknown} marker
 * @param {Identity} identity
 * @param {string} label */
function assertRuntimeMarker(marker, identity, label) {
  const runtimeMarker = assertRecord(marker, `${label} API marker`);
  const expectedFields = {
    build: identity.buildMarker,
    buildMarker: identity.buildMarker,
    sourceRevision: identity.sourceRevision,
    unitId: identity.unitId,
    version: identity.releaseVersion,
  };
  for (const [field, expected] of Object.entries(expectedFields)) {
    if (runtimeMarker[field] !== expected) {
      throw new Error(
        `${label} API marker ${field} does not match the C1 release identity.`,
      );
    }
  }
  return expectedFields;
}

/** @param {Expectations&{app:{id:string,api?:unknown,moduleFederation?:{name?:string}},baseUrl:string,uiBaseUrl:string,platform:string,fetchImpl?:typeof fetch}} input */
async function verifyServedBehavior({
  app,
  baseUrl,
  expectedApiValue,
  expectedUiValue,
  fetchImpl = fetch,
  identity,
  platform,
  uiBaseUrl,
}) {
  const label = `${platform} ${app.id} C1`;
  const api = assertRecord(app.api, `${label} API contract`);
  const apiPrefix = assertNonEmptyString(api['prefix'], `${label} API prefix`);
  const apiStem = assertNonEmptyString(api['stem'], `${label} API stem`);
  const ssrRoute = '/en';
  const uiRoute = '/en';
  const apiRoute = `${apiPrefix.replace(/\/$/u, '')}/${apiStem}`;
  const boundaryId = assertNonEmptyString(
    app.moduleFederation?.name,
    `${label} Module Federation name`,
  );

  const [ssr, ui, apiResponse] = await Promise.all([
    fetchText(joinUrl(baseUrl, ssrRoute), fetchImpl),
    fetchText(joinUrl(uiBaseUrl, uiRoute), fetchImpl),
    fetchText(joinUrl(baseUrl, apiRoute), fetchImpl),
  ]);
  for (const [surface, response] of Object.entries({
    api: apiResponse,
    ssr,
    ui,
  })) {
    if (response.ok !== true) {
      throw new Error(
        `${label} ${surface} returned HTTP ${response.status} from the executed C1 deployment.`,
      );
    }
  }

  const uiMarker = extractUiMarker(ssr.body);
  if (uiMarker !== identity.buildMarker) {
    throw new Error(
      `${label} SSR UI marker does not match the C1 release identity.`,
    );
  }
  const uiBody = ui.body;
  if (
    typeof uiBody !== 'string' ||
    !uiBody.includes(`data-modern-boundary-id="${boundaryId}"`) ||
    !uiBody.includes(`data-modern-mf-expose="${WIDGET_EXPOSE}"`)
  ) {
    throw new Error(
      `${label} shell did not SSR the native federated ${WIDGET_EXPOSE} boundary.`,
    );
  }
  const renderedText = visibleHtmlText(uiBody);
  if (!renderedText.includes(expectedUiValue)) {
    throw new Error(
      `${label} did not visibly render the exact expected C1 UI value.`,
    );
  }

  const apiBody = parseMaybeJson(apiResponse.body);
  const items = isRecord(apiBody) ? apiBody['items'] : undefined;
  const firstItem = Array.isArray(items) ? items[0] : undefined;
  if (!isRecord(firstItem) || firstItem['title'] !== expectedApiValue) {
    throw new Error(`${label} did not serve the exact expected C1 API value.`);
  }
  const marker = assertRuntimeMarker(firstItem['marker'], identity, label);

  return {
    platform,
    appId: app.id,
    baseUrls: {
      app: baseUrl,
      shell: uiBaseUrl,
    },
    routes: {
      api: apiRoute,
      ssr: ssrRoute,
      ui: uiRoute,
    },
    responses: {
      api: {
        bodySha256: sha256(Buffer.from(apiResponse.body, 'utf8')),
        contentType: apiResponse.contentType,
        status: apiResponse.status,
        value: firstItem['title'],
      },
      ssr: {
        bodySha256: sha256(Buffer.from(ssr.body, 'utf8')),
        buildMarker: uiMarker,
        contentType: ssr.contentType,
        status: ssr.status,
      },
      ui: {
        bodySha256: sha256(Buffer.from(ui.body, 'utf8')),
        boundaryId,
        contentType: ui.contentType,
        expose: WIDGET_EXPOSE,
        status: ui.status,
        value: expectedUiValue,
        visiblyRendered: true,
      },
    },
    identity: marker,
    result: 'pass',
  };
}

/** @param {{apps:{id:string}[]}} contract
 * @param {RevisionSelection} selection */
function operationalSourceRevisions(
  contract,
  { baselineRevision, changedAppId, changedRevision },
) {
  return Object.fromEntries(
    contract.apps.map(app => [
      app.id,
      app.id === changedAppId ? changedRevision : baselineRevision,
    ]),
  );
}

/** @param {string} workspace
 * @param {RevisionSelection&{platform:string,processEnv:NodeJS.ProcessEnv}} input */
function smokeTargets(
  workspace,
  { baselineRevision, changedAppId, changedRevision, platform, processEnv },
) {
  const { contract: sourceContract } = readSmokeContract(workspace);
  const contract = bindContractToExpectedReleaseIdentities({
    contract: sourceContract,
    expectedSourceRevisions: operationalSourceRevisions(sourceContract, {
      baselineRevision,
      changedAppId,
      changedRevision,
    }),
    platform,
    projectDir: workspace,
  });
  const { targets } = createSmokeTargets(contract, {
    env: processEnv,
    mode: 'local',
  });
  assertLocalTargetPorts(targets);
  return targets;
}

/** @param {SmokeTarget[]} targets
 * @param {string} appId */
function requiredSmokeTarget(targets, appId) {
  const target = targets.find(candidate => candidate.app.id === appId);
  if (target === undefined) {
    throw new Error(`Browser-smoke contract is missing app ${appId}.`);
  }
  return target;
}

/** @param {{artifactDir:string,fetchImpl?:typeof fetch,processEnv:NodeJS.ProcessEnv,projectDir:string,servers:ServerRecord[],startServerImpl?:typeof startServer,startup:{remoteLayers:SmokeTarget[][],shells:SmokeTarget[]},timeoutMs?:number,waitForTargetImpl?:typeof waitForTarget}} input */
async function startNodeTargetsInDependencyOrder({
  artifactDir,
  fetchImpl = fetch,
  processEnv,
  projectDir,
  servers,
  startServerImpl = startServer,
  startup,
  timeoutMs = 60_000,
  waitForTargetImpl = waitForTarget,
}) {
  /** @param {SmokeTarget[]} targets */
  const startAndWait = async targets => {
    for (const target of targets) {
      const server = startServerImpl(target, {
        artifactDir,
        processEnv,
        projectDir,
      });
      const record = { server, target };
      servers.push(record);
      await waitForTargetImpl(target, {
        fetchImpl,
        requireManifest: isBrowserProducer(target.app),
        serverExit: server.exited,
        serverLogPath: server.logPath,
        timeoutMs,
      });
    }
  };

  for (const layer of startup.remoteLayers) {
    await startAndWait(layer);
  }
  await startAndWait(startup.shells);
}

/** @param {ServedInput} input */
async function runNodeServedBehavior({
  apps,
  artifactDir,
  baselineRevision,
  changedRevision,
  expectedApiValue,
  expectedUiValue,
  identity,
  processEnv,
  workspace,
}) {
  const targets = smokeTargets(workspace, {
    baselineRevision,
    changedAppId: apps.changed.id,
    changedRevision,
    platform: 'node',
    processEnv,
  });
  const changedTarget = requiredSmokeTarget(targets, apps.changed.id);
  requiredSmokeTarget(targets, apps.sibling.id);
  const shellTarget = requiredSmokeTarget(targets, apps.shell.id);
  const startup = orderTargetsForLocalStartup(targets);
  await assertLocalPortsAvailable(startup.validation);
  /** @type {ServerRecord[]} */
  const servers = [];
  let result;
  let failure;
  try {
    await startNodeTargetsInDependencyOrder({
      artifactDir,
      processEnv,
      projectDir: workspace,
      servers,
      startup,
      ...(operationalDiagnosticDirectory(workspace) !== undefined
        ? {
            fetchImpl: diagnosticFetch(changedTarget, artifactDir),
          }
        : {}),
    });
    result = await verifyServedBehavior({
      app: changedTarget.app,
      baseUrl: changedTarget.baseUrl,
      expectedApiValue,
      expectedUiValue,
      identity,
      platform: 'node',
      uiBaseUrl: shellTarget.baseUrl,
    });
  } catch (error) {
    failure = error;
  }
  const stopResults = await Promise.allSettled(
    servers.reverse().map(({ server }) => server.stop()),
  );
  const stopFailures = stopResults.flatMap(stopResult =>
    stopResult.status === 'rejected' ? [stopResult.reason] : [],
  );
  if (stopFailures.length > 0) {
    failure =
      failure !== undefined
        ? new AggregateError(
            [failure, ...stopFailures],
            'Node behavior proof and server cleanup both failed.',
          )
        : new AggregateError(
            stopFailures,
            'Failed to stop Node operational-independence servers.',
          );
  }
  if (failure !== undefined) {
    throw failure;
  }
  return result;
}

/** @param {{changed?:{id?:string},shell?:{id?:string}}} apps */
function servedBehaviorAppIds(apps) {
  const appId = apps?.changed?.id;
  const shellId = apps?.shell?.id;
  if (
    typeof appId !== 'string' ||
    appId.length === 0 ||
    typeof shellId !== 'string' ||
    shellId.length === 0 ||
    appId === shellId
  ) {
    throw new Error(
      'Served-behavior proof requires distinct changed-MicroVertical and shell app ids.',
    );
  }
  return { appId, shellId };
}

/** @param {ServedInput} input */
async function runWorkerdServedBehavior({
  apps,
  artifactDir,
  baselineRevision,
  changedRevision,
  expectedApiValue,
  expectedUiValue,
  identity,
  processEnv,
  workspace,
}) {
  const { appId, shellId } = servedBehaviorAppIds(apps);
  const targets = smokeTargets(workspace, {
    baselineRevision,
    changedAppId: apps.changed.id,
    changedRevision,
    platform: 'workerd',
    processEnv,
  });
  const target = requiredSmokeTarget(targets, appId);
  const server = await startWorkerdProof({
    artifactDir,
    processEnv,
    projectDir: workspace,
    requireTargetUrls: true,
    timeoutMs: 60_000,
  });
  let result;
  let failure;
  try {
    const baseUrl = server.targetUrls?.[appId];
    const uiBaseUrl = server.targetUrls?.[shellId];
    if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
      throw new Error(
        `Generated workerd proof did not publish a target URL for ${appId}.`,
      );
    }
    if (typeof uiBaseUrl !== 'string' || uiBaseUrl.length === 0) {
      throw new Error(
        `Generated workerd proof did not publish a target URL for ${shellId}.`,
      );
    }
    const workerdTarget = { ...target, baseUrl };
    await waitForTarget(workerdTarget, {
      fetchImpl: fetch,
      serverExit: server.exited,
      serverLogPath: server.logPath,
      timeoutMs: 60_000,
    });
    result = await verifyServedBehavior({
      app: target.app,
      baseUrl,
      expectedApiValue,
      expectedUiValue,
      identity,
      platform: 'workerd',
      uiBaseUrl,
    });
  } catch (error) {
    failure = error;
  }
  try {
    await server.stop();
  } catch (stopError) {
    failure =
      failure !== undefined
        ? new AggregateError(
            [failure, stopError],
            'Workerd behavior proof and server cleanup both failed.',
          )
        : stopError;
  }
  if (failure !== undefined) {
    throw failure;
  }
  return result;
}

/** @param {string[]} changedPaths
 * @param {string} appPath */
function assertChangedPathsOwnedBy(changedPaths, appPath) {
  const normalizedOwner = normalizeLogicalPath(appPath, 'changed app path');
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) {
    throw new Error('C1 must change at least one tracked file.');
  }
  const unexpected = changedPaths.filter(changedPath => {
    const normalized = normalizeLogicalPath(changedPath, 'changed Git path');
    return (
      normalized !== normalizedOwner &&
      !normalized.startsWith(`${normalizedOwner}/`)
    );
  });
  if (unexpected.length > 0) {
    throw new Error(
      `C1 changes files outside ${normalizedOwner}: ${unexpected.join(', ')}`,
    );
  }
  return [...changedPaths];
}

/** @param {string} packageName
 * @param {string} target */
function createBuildCommand(packageName, target) {
  if (target !== 'node' && target !== 'cloudflare') {
    throw new Error(`Unsupported build target: ${String(target)}.`);
  }
  return {
    command: 'pnpm',
    args: [
      '--filter',
      assertNonEmptyString(packageName, 'package name'),
      'run',
      `${target}:build`,
    ],
  };
}

/** @param {string} command
 * @param {string[]} args
 * @param {ProcessOptions&{capture?:boolean,cwd?:string}} options */
function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: options.capture === true ? 'utf8' : undefined,
    env: options.env ?? process.env,
    stdio: options.capture === true ? 'pipe' : ['ignore', 2, 2],
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  const allowedExitCodes = options.allowedExitCodes ?? [0];
  if (result.status === null || !allowedExitCodes.includes(result.status)) {
    const detail =
      options.capture === true
        ? `\n${String(result.stderr.length > 0 ? result.stderr : result.stdout).trim()}`
        : '';
    throw new Error(
      `Command failed (${String(result.status)}): ${[command, ...args].join(' ')}${detail}`,
    );
  }
  return {
    exitCode: result.status,
    stdout: options.capture === true ? result.stdout.toString().trim() : '',
  };
}

/** @param {EnvOverrides} packageManagerEnv */
function createOperationalProcessEnv(packageManagerEnv = {}) {
  const env = { ...process.env, ...packageManagerEnv };
  delete env['ULTRAMODERN_SOURCE_REVISION'];
  delete env['MODERNJS_DEPLOY'];
  return env;
}

/** @param {string} workspace
 * @param {string[]} args
 * @param {ProcessOptions} options */
function git(workspace, args, options = {}) {
  return runProcess('git', args, {
    cwd: workspace,
    capture: true,
    env: options.env,
    allowedExitCodes: options.allowedExitCodes,
  });
}

/** @param {string} workspace
 * @param {string} expectedHead
 * @param {string} label
 * @param {NodeJS.ProcessEnv} env */
function assertCleanGitWorkspace(workspace, expectedHead, label, env) {
  const head = git(workspace, ['rev-parse', 'HEAD'], { env }).stdout;
  if (head !== expectedHead) {
    throw new Error(`${label} HEAD must be ${expectedHead}; received ${head}.`);
  }
  const status = git(
    workspace,
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { env },
  ).stdout;
  if (status !== '') {
    throw new Error(`${label} Git workspace is dirty:\n${status}`);
  }
}

/** @param {string} workspace */
function readCanonicalTopologyApps(workspace) {
  const topology = JSON.parse(
    fs.readFileSync(
      path.join(workspace, 'topology/reference-topology.json'),
      'utf8',
    ),
  );
  const overlay = JSON.parse(
    fs.readFileSync(
      path.join(workspace, 'topology/local-overlays/development.json'),
      'utf8',
    ),
  );
  if (
    !isRecord(topology?.shell) ||
    !Array.isArray(topology.verticals) ||
    (topology.shells !== undefined && !Array.isArray(topology.shells))
  ) {
    throw new Error(
      'Reference topology must declare a shell, verticals and optional shells.',
    );
  }
  const records = [
    topology.shell,
    ...topology.verticals,
    ...(topology.shells ?? []),
  ];
  const ids = new Set();
  const paths = new Set();
  const ports = new Set();
  const workspaceReal = fs.realpathSync(workspace);
  return records.map((entry, index) => {
    const id = assertNonEmptyString(entry?.id, 'topology app id');
    if (ids.has(id)) throw new Error(`Duplicate topology app id ${id}.`);
    ids.add(id);
    const kind =
      index === 0 || index > topology.verticals.length ? 'shell' : 'vertical';
    if (entry.kind !== kind)
      throw new Error(`Topology app ${id} must have kind ${kind}.`);
    const appPath = normalizeLogicalPath(entry.path, `${id}.path`);
    const appRoot = fs.realpathSync(path.join(workspace, appPath));
    if (!isPathInside(workspaceReal, appRoot) || paths.has(appRoot))
      throw new Error(`Topology app ${id} has an unsafe or duplicate path.`);
    paths.add(appRoot);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'),
    );
    const packageName = assertNonEmptyString(
      manifest.name,
      `${id} package name`,
    );
    if (entry.package !== undefined && entry.package !== packageName)
      throw new Error(
        `Topology app ${id} package identity disagrees with its manifest.`,
      );
    const port = overlay?.ports?.[id];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port))
      throw new Error(
        `Topology app ${id} has a missing or duplicate overlay port.`,
      );
    ports.add(port);
    return { id, kind, path: appPath, package: packageName, port };
  });
}

/** @param {string} workspace
 * @param {AppIds} ids */
function readTopologyApps(workspace, ids) {
  const topologyApps = readCanonicalTopologyApps(workspace);
  /** @param {string} id
   * @param {'shell'|'vertical'} expectedKind */
  const resolve = (id, expectedKind) => {
    const app = topologyApps.find(candidate => candidate?.id === id);
    if (app === undefined) {
      throw new Error(`Missing generated topology app "${id}".`);
    }
    if (app.kind !== expectedKind) {
      throw new Error(
        `Topology app ${id} must have kind ${expectedKind}; received ${String(app.kind)}.`,
      );
    }
    return {
      id,
      kind: expectedKind,
      package: app.package,
      path: app.path,
    };
  };
  const apps = {
    shell: resolve(ids.shell, 'shell'),
    changed: resolve(ids.changed, 'vertical'),
    sibling: resolve(ids.sibling, 'vertical'),
  };
  if (new Set(Object.values(apps).map(app => app.id)).size !== 3) {
    throw new Error('Shell, changed, and sibling app IDs must be distinct.');
  }
  return apps;
}

/** @param {{workspace:string,apps:Apps,target:string,roles:Role[],env:NodeJS.ProcessEnv,run?:BuildRunner|undefined}} input */
function buildApps({ workspace, apps, target, roles, env, run = runProcess }) {
  const commands = [];
  for (const role of roles) {
    const app = apps[role];
    const build = createBuildCommand(app.package, target);
    run(build.command, build.args, { cwd: workspace, env });
    commands.push({
      appId: app.id,
      package: app.package,
      command: [build.command, ...build.args],
    });
  }
  return commands;
}

// Coverage guard for the reused acceptance build: the proof consumes every
// topology app's C0 artifacts on the requested target, never a sibling build.
/** @param {string} workspace
 * @param {string} target */
function assertBaselineBuildCoverage(workspace, target) {
  if (target !== 'node' && target !== 'cloudflare')
    throw new Error(`Unsupported build target: ${target}.`);
  const topologyApps = readCanonicalTopologyApps(workspace);
  let verticalCount = 0;
  for (const app of topologyApps) {
    const appId = assertNonEmptyString(app?.id, 'topology app id');
    const appPath = normalizeLogicalPath(app?.path, `${appId}.path`);
    const outputRoot = path.join(workspace, appPath, '.output', target);
    if (app.kind === 'vertical') {
      const envelopePath = path.join(outputRoot, ENVELOPE_RELATIVE_PATH);
      let envelope;
      try {
        envelope = JSON.parse(fs.readFileSync(envelopePath, 'utf8'));
      } catch (error) {
        throw new Error(
          `C0 ${target} build left MicroVertical ${appId} without a parseable release envelope at ${envelopePath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (envelope?.target !== target) {
        throw new Error(
          `MicroVertical ${appId} baseline envelope target must be ${target}; received ${String(envelope?.target)}.`,
        );
      }
      if (
        envelope.schemaVersion !== MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION
      )
        throw new Error(
          `MicroVertical ${appId} baseline envelope schema is invalid.`,
        );
      verticalCount += 1;
    } else if (
      !fs.existsSync(outputRoot) ||
      fs.readdirSync(outputRoot).length === 0
    ) {
      throw new Error(
        `C0 ${target} build left ${appId} without .output/${target} artifacts.`,
      );
    }
  }
  if (verticalCount === 0) {
    throw new Error(
      'Baseline build coverage found no MicroVertical apps in reference topology.',
    );
  }
  return { appCount: topologyApps.length, verticalCount };
}

/** @param {string} workspace
 * @param {Apps} apps
 * @param {string} target
 * @param {Role[]} roles */
function removeOutputs(workspace, apps, target, roles) {
  for (const role of roles) {
    fs.rmSync(path.join(workspace, apps[role].path, '.output', target), {
      recursive: true,
      force: true,
    });
  }
}

/** @param {string} workspace
 * @param {Apps} apps
 * @param {string} target
 * @param {Record<string,Identity>} forbiddenIdentities */
function captureApps(workspace, apps, target, forbiddenIdentities = {}) {
  return Object.fromEntries(
    Object.values(apps).map(app => [
      app.id,
      captureAppOutput(workspace, app, target, forbiddenIdentities[app.id]),
    ]),
  );
}

/** @param {string} workspace
 * @param {string} baselineRef
 * @param {string} changedRef
 * @param {NodeJS.ProcessEnv} env */
function resolveCommitTransition(workspace, baselineRef, changedRef, env) {
  const baseline = git(
    workspace,
    ['rev-parse', '--verify', `${baselineRef}^{commit}`],
    { env },
  ).stdout;
  const changed = git(
    workspace,
    ['rev-parse', '--verify', `${changedRef}^{commit}`],
    { env },
  ).stdout;
  if (baseline === changed) {
    throw new Error('C0 and C1 must be different commits.');
  }
  const parentLine = git(
    workspace,
    ['rev-list', '--parents', '-n', '1', changed],
    { env },
  ).stdout.split(/\s+/u);
  if (parentLine.length !== 2 || parentLine[1] !== baseline) {
    throw new Error('C1 must be a single-parent commit directly on C0.');
  }
  const changedPaths = git(
    workspace,
    ['diff', '--name-only', '--no-renames', baseline, changed, '--'],
    { env },
  )
    .stdout.split('\n')
    .filter(Boolean);
  return { baseline, changed, changedPaths };
}

/** @param {string} workspace
 * @param {ReturnType<typeof currentCheckout>} original
 * @param {NodeJS.ProcessEnv} env */
function restoreCheckout(workspace, original, env) {
  const currentHead = git(workspace, ['rev-parse', 'HEAD'], { env }).stdout;
  if (original.branch !== undefined && original.branch !== '') {
    if (
      currentHead !== original.head ||
      original.branch !==
        git(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
          allowedExitCodes: [0, 1],
          env,
        }).stdout
    ) {
      git(workspace, ['switch', original.branch], { env });
    }
  } else if (currentHead !== original.head) {
    git(workspace, ['switch', '--detach', original.head], { env });
  }
}

/** @param {string} outputPath
 * @param {unknown} evidence */
function writeEvidence(outputPath, evidence) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(evidence, null, 2)}\n`);
  fs.renameSync(temporaryPath, outputPath);
}

// Snapshots the C0 artifacts an acceptance build just produced. The proof
// never rebuilds C0: it compares C1 against exactly these bytes, so the
// snapshot must be taken on a clean C0 checkout before anything else runs.
/** @param {{workspace:string,target:string,ids:AppIds,packageManagerEnv?:EnvOverrides}} input */
function captureOperationalBaseline({
  workspace,
  target,
  ids,
  packageManagerEnv,
}) {
  const root = fs.realpathSync(path.resolve(workspace));
  const env = createOperationalProcessEnv(packageManagerEnv);
  const revision = git(root, ['rev-parse', 'HEAD'], { env }).stdout;
  assertCleanGitWorkspace(root, revision, `${target} C0 build`, env);
  assertBaselineBuildCoverage(root, target);
  const apps = readTopologyApps(root, ids);
  const diagnosticDir = operationalDiagnosticDirectory(root);
  if (diagnosticDir !== undefined)
    captureRuntimeDiagnostic({
      workspace: root,
      app: apps.changed,
      directory: diagnosticDir,
      phase: `C0-${target}`,
      target,
    });
  return {
    target,
    workspace: root,
    revision,
    apps,
    outputs: captureApps(root, apps, target),
  };
}

/** @param {string} workspace */
function operationalDiagnosticDirectory(workspace) {
  const directory = process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
  if (directory === undefined || directory === '') return undefined;
  const temporary = process.env['RUNNER_TEMP'];
  if (
    temporary === undefined ||
    temporary === '' ||
    !path.isAbsolute(directory) ||
    !isPathInside(fs.realpathSync(temporary), path.resolve(directory)) ||
    path.resolve(directory) === fs.realpathSync(temporary) ||
    isPathInside(workspace, path.resolve(directory))
  )
    throw new Error(
      'ERP diagnostics must use a dedicated runner temporary directory',
    );
  fs.mkdirSync(directory, { recursive: true });
  if (!isPathInside(fs.realpathSync(temporary), fs.realpathSync(directory)))
    throw new Error(
      'ERP diagnostic directory escapes runner temporary ownership',
    );
  return directory;
}

/** @param {string} source
 * @param {string} destination */
function captureDiagnosticLog(source, destination) {
  const text = fs
    .readFileSync(source, 'utf8')
    .replace(/\bhttps?:\/\/\S+/giu, '[URL omitted]')
    .replace(/\b(?:cookie|set-cookie)\s*:[^\n]*/giu, 'Cookie: [REDACTED]');
  fs.writeFileSync(destination, boundFailureEvidence(text, 65_536));
}

/** @param {{workspace:string,app:{id:string,path:string},directory:string,phase:string,target:string}} input */
function captureRuntimeDiagnostic({
  workspace,
  app,
  directory,
  phase,
  target,
}) {
  const source = path.join(workspace, app.path);
  const destination = path.join(directory, phase);
  const output = path.join(source, '.output', target);
  const owner = fs.realpathSync(path.dirname(workspace));
  /** @type {string[]} */
  const omitted = [];
  /** @type {{path:string,originalTarget:string}[]} */
  const links = [];
  /** @type {Map<string,string>} */
  const copied = new Map();
  /** @param {string} name */
  const excluded = name =>
    name.startsWith('.env') ||
    ['.npmrc', '.pnpmrc', '.cache', '.git'].includes(name);
  fs.mkdirSync(destination, { recursive: true });
  /** @param {string} filename
   * @param {string} target */
  const copy = (filename, target) => {
    const base = path.basename(filename);
    if (excluded(base)) {
      omitted.push(path.relative(output, filename));
      return;
    }
    const real = fs.realpathSync(filename);
    if (!isPathInside(owner, real))
      throw new Error(
        'Diagnostic runtime dependency escapes the owned fixture',
      );
    if (path.relative(owner, real).split(path.sep).some(excluded)) {
      omitted.push(path.relative(output, filename));
      return;
    }
    if (fs.lstatSync(filename).isSymbolicLink())
      links.push({
        path: path.relative(output, filename),
        originalTarget: fs.readlinkSync(filename),
      });
    const prior = copied.get(real);
    if (prior !== undefined) {
      const relative = path.relative(path.dirname(target), prior);
      fs.symlinkSync(relative === '' ? '.' : relative, target);
      return;
    }
    copied.set(real, target);
    const stat = fs.statSync(filename);
    if (stat.isDirectory()) {
      fs.mkdirSync(target, { recursive: true });
      for (const name of fs.readdirSync(filename).sort())
        copy(path.join(filename, name), path.join(target, name));
    } else if (stat.isFile()) fs.copyFileSync(filename, target);
    else throw new Error('Unsupported diagnostic runtime entry');
  };
  copy(output, path.join(destination, 'output'));
  for (const relative of [
    'package.json',
    'modern.config.ts',
    'src/modern.runtime.ts',
    'src/erp-render-diagnostics.ts',
    'src/routes/layout.tsx',
    'src/routes/[lang]/page.tsx',
  ]) {
    const filename = path.join(source, relative);
    if (!fs.existsSync(filename)) continue;
    if (!isPathInside(owner, fs.realpathSync(filename)))
      throw new Error('Diagnostic source escapes the owned fixture');
    const target = path.join(destination, 'source', relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(filename, target);
  }
  writeEvidence(path.join(destination, 'snapshot.json'), {
    kind: 'erp-runtime-diagnostic',
    phase,
    appId: app.id,
    omitted,
    materializedLinks: links,
    output: createTreeSnapshot(path.join(destination, 'output')),
  });
}

/** @param {string} body */
function diagnosticResponseStructure(body) {
  const scripts = [
    ...body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu),
  ];
  let ssr;
  for (const match of scripts) {
    const payload = /id=["']__MODERN_SSR_DATA__["']/u.test(match[0])
      ? match[1]
      : match[1]?.match(
          /^\s*window\._SSR_DATA\s*=\s*([\s\S]*?)\s*;?\s*$/u,
        )?.[1];
    if (payload === undefined || payload === '' || payload.length > 1_048_576)
      continue;
    try {
      const data = JSON.parse(payload);
      ssr = {
        mode: ['string', 'stream'].includes(data.mode) ? data.mode : 'unknown',
        renderLevel: [0, 2].includes(data.renderLevel)
          ? data.renderLevel
          : 'unknown',
      };
    } catch {}
  }
  const inert = body.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, '');
  return {
    byteLength: Buffer.byteLength(body),
    sha256: sha256(Buffer.from(body)),
    hasBuildMarker: extractUiMarker(body) !== undefined,
    scriptCount: scripts.length,
    // Tags only: never copy attributes, text, initialData, or executable scripts.
    tags: Object.fromEntries(
      ['html', 'body', 'div', 'main', 'template', 'title'].map(tag => [
        tag,
        [
          ...inert.matchAll(
            /<\/?([a-z][a-z0-9:-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/giu,
          ),
        ].filter(match => match[1]?.toLowerCase() === tag).length,
      ]),
    ),
    ...(ssr !== undefined ? { ssr } : {}),
  };
}

/** @param {{baseUrl:string,routes:{ssr:string}}} target
 * @param {string} artifactDir
 * @param {typeof fetch} fetchImpl
 * @returns {typeof fetch} */
function diagnosticFetch(target, artifactDir, fetchImpl = fetch) {
  return async (url, options) => {
    const response = await fetchImpl(url, options);
    if (url === joinUrl(target.baseUrl, target.routes.ssr)) {
      try {
        writeEvidence(path.join(artifactDir, 'failed-response.json'), {
          status: response.status,
          structure: diagnosticResponseStructure(await response.clone().text()),
        });
      } catch {
        // Observation cannot replace the response or native readiness failure.
        console.error('ERP response diagnostic collection failed');
      }
    }
    return response;
  };
}

/** @param {string} workspace
 * @param {NodeJS.ProcessEnv} env */
function currentCheckout(workspace, env) {
  const branch = git(
    workspace,
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    {
      allowedExitCodes: [0, 1],
      env,
    },
  );
  return {
    branch: branch.exitCode === 0 ? branch.stdout : undefined,
    head: git(workspace, ['rev-parse', 'HEAD'], { env }).stdout,
  };
}

// Proves one target: rebuild only the changed MicroVertical at C1, require the
// shell and sibling C0 bytes captured by captureOperationalBaseline to be
// untouched, and serve C1 beside the C0 siblings. The checkout is restored
// before returning, so the caller keeps building at C0 afterwards.
/** @param {{baseline:ReturnType<typeof captureOperationalBaseline>,changedRef:string,expectedApiValue:string,expectedUiValue:string,packageManagerEnv?:EnvOverrides,run?:BuildRunner|undefined}} input */
async function proveOperationalTarget({
  baseline,
  changedRef,
  expectedApiValue,
  expectedUiValue,
  packageManagerEnv,
  run,
}) {
  const { apps, target, workspace } = baseline;
  const processEnv = createOperationalProcessEnv(packageManagerEnv);
  assertNonEmptyString(expectedApiValue, 'expected C1 API value');
  assertNonEmptyString(expectedUiValue, 'expected C1 UI value');
  const transition = resolveCommitTransition(
    workspace,
    baseline.revision,
    changedRef,
    processEnv,
  );
  assertChangedPathsOwnedBy(transition.changedPaths, apps.changed.path);
  const original = currentCheckout(workspace, processEnv);
  if (original.head !== transition.baseline) {
    throw new Error(
      `${target} operational proof must start on C0 ${transition.baseline}, where its baseline was captured; HEAD is ${original.head}.`,
    );
  }
  assertCleanGitWorkspace(workspace, original.head, `${target} C0`, processEnv);

  const runtimeArtifactDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'ultramodern-operational-runtime-'),
  );
  const diagnosticDir = operationalDiagnosticDirectory(workspace);
  let proof;
  let failure;
  try {
    git(workspace, ['switch', '--detach', transition.changed], {
      env: processEnv,
    });
    assertCleanGitWorkspace(
      workspace,
      transition.changed,
      `${target} C1`,
      processEnv,
    );
    removeOutputs(workspace, apps, target, ['changed']);
    const changedCommands = buildApps({
      workspace,
      apps,
      target,
      roles: ['changed'],
      env: processEnv,
      run,
    });
    assertCleanGitWorkspace(
      workspace,
      transition.changed,
      `${target} C1 after build`,
      processEnv,
    );
    const previous = baseline.outputs[apps.changed.id]?.envelope;
    if (previous === undefined || 'present' in previous)
      throw new Error('Missing C0 release envelope.');
    const changed = captureApps(workspace, apps, target, {
      [apps.changed.id]: previous.identity,
    });
    const comparison = compareTargetSnapshots({
      target,
      baseline: baseline.outputs,
      changed,
      apps,
      revisions: transition,
    });
    const served = {
      apps,
      artifactDir: runtimeArtifactDir,
      baselineRevision: transition.baseline,
      changedRevision: transition.changed,
      expectedApiValue,
      expectedUiValue,
      identity: comparison.changed.afterIdentity,
      processEnv,
      workspace,
    };
    const servedBehavior =
      target === 'node'
        ? await runNodeServedBehavior(served)
        : await runWorkerdServedBehavior(served);
    assertCleanGitWorkspace(
      workspace,
      transition.changed,
      `${target} C1 after served-behavior proof`,
      processEnv,
    );
    proof = {
      changedCommands,
      baseline: baseline.outputs,
      changed,
      comparison,
      servedBehavior,
    };
  } catch (error) {
    failure = error;
    if (diagnosticDir !== undefined) {
      try {
        fs.mkdirSync(path.join(diagnosticDir, `C1-${target}`), {
          recursive: true,
        });
        for (const filename of fs
          .readdirSync(runtimeArtifactDir)
          .filter(name => name.endsWith('.log'))) {
          captureDiagnosticLog(
            path.join(runtimeArtifactDir, filename),
            path.join(diagnosticDir, `C1-${target}`, filename),
          );
        }
        if (target === 'node') {
          // Servers are already stopped; capture the failed response inside
          // runNodeServedBehavior instead of requesting a different deployment.
          const responseFile = path.join(
            runtimeArtifactDir,
            'failed-response.json',
          );
          if (fs.existsSync(responseFile))
            fs.copyFileSync(
              responseFile,
              path.join(diagnosticDir, `C1-${target}`, 'response.json'),
            );
        }
        captureRuntimeDiagnostic({
          workspace,
          app: apps.changed,
          directory: diagnosticDir,
          phase: `C1-${target}`,
          target,
        });
      } catch (diagnosticError) {
        console.error(
          'ERP diagnostic capture failed:',
          boundFailureEvidence(
            diagnosticError instanceof Error
              ? diagnosticError.message
              : String(diagnosticError),
            512,
          ),
        );
      }
    }
  } finally {
    fs.rmSync(runtimeArtifactDir, { recursive: true, force: true });
    try {
      restoreCheckout(workspace, original, processEnv);
    } catch (restoreError) {
      failure =
        failure !== undefined
          ? new AggregateError(
              [failure, restoreError],
              'Proof and checkout restoration both failed.',
            )
          : restoreError;
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
  if (proof === undefined) throw new Error('Missing operational proof.');
  return { target, workspace, apps, transition, proof };
}

/** @param {{node:TargetProof,cloudflare:TargetProof,out?:string}} input */
function assembleOperationalEvidence({ node, cloudflare, out }) {
  if (node?.target !== 'node' || cloudflare?.target !== 'cloudflare') {
    throw new Error(
      'Operational evidence needs one Node and one Cloudflare target proof.',
    );
  }
  if (
    node.workspace !== cloudflare.workspace ||
    canonicalSerialize(node.apps) !== canonicalSerialize(cloudflare.apps) ||
    canonicalSerialize(node.transition) !==
      canonicalSerialize(cloudflare.transition)
  ) {
    throw new Error(
      'Node and Cloudflare operational proofs must cover the same workspace, apps, and C0 -> C1 transition.',
    );
  }
  const { apps, transition } = node;
  const evidence = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    kind: 'ultramodern-operational-independence-proof',
    workspace: node.workspace,
    commits: {
      baseline: transition.baseline,
      changed: transition.changed,
      changedPaths: transition.changedPaths,
      ownerPath: apps.changed.path,
    },
    apps,
    targets: { node: node.proof, cloudflare: cloudflare.proof },
    crossTarget: assertCrossTargetIdentity(
      requiredSnapshot(node.proof.changed, apps.changed.id),
      requiredSnapshot(cloudflare.proof.changed, apps.changed.id),
    ),
    result: 'pass',
  };
  if (out !== undefined && out !== '') {
    writeEvidence(path.resolve(out), evidence);
  }
  return evidence;
}

export {
  assembleOperationalEvidence,
  assertBaselineBuildCoverage,
  assertByteIdentical,
  assertChangedPathsOwnedBy,
  assertCrossTargetIdentity,
  canonicalSerialize,
  captureDiagnosticLog,
  captureOperationalBaseline,
  captureRuntimeDiagnostic,
  compareTargetSnapshots,
  createBuildCommand,
  createOperationalProcessEnv,
  diagnosticFetch,
  diagnosticResponseStructure,
  digestCanonical,
  operationalSourceRevisions,
  proveOperationalTarget,
  readAndVerifyEnvelope,
  readTopologyApps,
  servedBehaviorAppIds,
  sha256,
  startNodeTargetsInDependencyOrder,
  verifyServedBehavior,
};
