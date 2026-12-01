#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertReleaseEnvelopeRendererBinding,
  assertRendererReleaseArtifactBinding,
} from '../ultramodern-publish/lib/renderer-release-binding.mjs';
import {
  assertLocalPortsAvailable,
  startServer,
  startWorkerdProof,
} from './browser-smoke/bootstrap.mjs';
import { readSmokeContract } from './browser-smoke/contract.mjs';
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
  createSmokeTargets,
  orderTargetsForLocalStartup,
} from './browser-smoke/targets.mjs';
import { canonicalSerialize, digestCanonical } from './canonical-digest.mjs';
import {
  releaseIdentityCoherence,
  rendererReleaseCoherence,
} from './published-create-proof/acceptance-contract.mjs';

const EVIDENCE_SCHEMA_VERSION = 1;
const ENVELOPE_RELATIVE_PATH = 'release/microvertical-release-envelope.json';
const IDENTITY_CARRIERS_RELATIVE_PATH =
  'release/microvertical-release-identity-carriers.json';
const IDENTITY_CARRIERS_KIND = 'ultramodern-release-identity-carriers';
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SOURCE_REVISION_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SURFACE_NAMES = ['uiClient', 'ssr', 'apiBackend', 'backendFederation'];
const WIDGET_EXPOSE = './Widget';

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function assertRecord(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value;
}

function assertExactKeys(value, expected, label) {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (canonicalSerialize(actual) !== canonicalSerialize(sortedExpected)) {
    throw new Error(
      `${label} must contain exactly ${sortedExpected.join(', ')}; received ${actual.join(', ')}.`,
    );
  }
}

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

function isPathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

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

function readAndVerifyReleaseArtifact(outputRoot, value, index) {
  const label = `envelope.artifacts[${index}]`;
  const artifact = assertRecord(value, label);
  const kind = assertNonEmptyString(artifact.kind, `${label}.kind`);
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
  if (!expectedKeys) {
    throw new Error(`${label}.kind must be "file" or "symbolic-link".`);
  }
  assertExactKeys(artifact, expectedKeys, label);

  const logicalPath = normalizeLogicalPath(
    artifact.logicalPath,
    `${label}.logicalPath`,
  );
  const runtime = assertNonEmptyString(artifact.runtime, `${label}.runtime`);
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
    const byteLength = artifact.byteLength;
    if (
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0
    ) {
      throw new Error(`${label}.byteLength must be a non-negative integer.`);
    }
    const artifactDigest = assertNonEmptyString(
      artifact.sha256,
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
    typeof artifact.linkTarget !== 'string' ||
    artifact.linkTarget.length === 0
  ) {
    throw new Error(`${label}.linkTarget must be a non-empty string.`);
  }
  const linkTarget = fs.readlinkSync(lexicalPath);
  if (linkTarget !== artifact.linkTarget) {
    throw new Error(
      `Symbolic-link artifact "${logicalPath}" linkTarget does not match final output.`,
    );
  }
  const targetKind =
    artifact.targetKind === 'file' || artifact.targetKind === 'directory'
      ? artifact.targetKind
      : undefined;
  if (!targetKind) {
    throw new Error(`${label}.targetKind must be "file" or "directory".`);
  }
  const targetLogicalPath = normalizeLogicalPath(
    artifact.targetLogicalPath,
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
    linkTarget: artifact.linkTarget,
    targetKind,
    targetLogicalPath,
  };
}

function createTreeSnapshot(root) {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Expected final output directory at ${root}.`);
  }
  const entries = [];
  const visit = (directory, prefix = '') => {
    const names = fs
      .readdirSync(directory)
      .sort((left, right) => left.localeCompare(right));
    for (const name of names) {
      const absolutePath = path.join(directory, name);
      const relativePath = prefix ? `${prefix}/${name}` : name;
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

function assertIdentity(value, label = 'envelope.identity') {
  const identity = assertRecord(value, label);
  assertExactKeys(
    identity,
    ['unitId', 'buildMarker', 'sourceRevision', 'releaseVersion'],
    label,
  );
  const sourceRevision = assertNonEmptyString(
    identity.sourceRevision,
    `${label}.sourceRevision`,
  );
  if (!SOURCE_REVISION_PATTERN.test(sourceRevision)) {
    throw new Error(
      `${label}.sourceRevision must be an exact lowercase Git object ID.`,
    );
  }
  return {
    unitId: assertNonEmptyString(identity.unitId, `${label}.unitId`),
    buildMarker: assertNonEmptyString(
      identity.buildMarker,
      `${label}.buildMarker`,
    ),
    sourceRevision,
    releaseVersion: assertNonEmptyString(
      identity.releaseVersion,
      `${label}.releaseVersion`,
    ),
  };
}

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

function readAndVerifyIdentityCarriers({
  artifactByPath,
  identity,
  options,
  outputRoot,
  surfacePaths,
}) {
  const metadataArtifact = artifactByPath.get(IDENTITY_CARRIERS_RELATIVE_PATH);
  if (!metadataArtifact || metadataArtifact.kind !== 'file') {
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
    metadata.schemaVersion !== 1 ||
    metadata.kind !== IDENTITY_CARRIERS_KIND
  ) {
    throw new Error('Release identity carrier metadata schema is invalid.');
  }
  const metadataIdentity = assertIdentity(
    metadata.identity,
    'release identity carrier metadata.identity',
  );
  if (canonicalSerialize(metadataIdentity) !== canonicalSerialize(identity)) {
    throw new Error(
      'Release identity carrier metadata does not match the release envelope identity.',
    );
  }
  if (
    options.forbiddenIdentity &&
    metadataIdentity.buildMarker === options.forbiddenIdentity.buildMarker &&
    metadataIdentity.sourceRevision === options.forbiddenIdentity.sourceRevision
  ) {
    throw new Error(
      'Release identity carrier metadata retains the prior release identity.',
    );
  }
  if (!Array.isArray(metadata.carriers) || metadata.carriers.length === 0) {
    throw new Error(
      'Release identity carrier metadata must declare at least one carrier.',
    );
  }

  const carriers = metadata.carriers.map((value, index) => {
    const label = `release identity carrier metadata.carriers[${index}]`;
    const carrier = assertRecord(value, label);
    assertExactKeys(
      carrier,
      ['logicalPath', 'byteLength', 'sha256', 'surfaces'],
      label,
    );
    const logicalPath = normalizeLogicalPath(
      carrier.logicalPath,
      `${label}.logicalPath`,
    );
    const byteLength = carrier.byteLength;
    if (
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0
    ) {
      throw new Error(`${label}.byteLength must be a non-negative integer.`);
    }
    const artifactDigest = assertNonEmptyString(
      carrier.sha256,
      `${label}.sha256`,
    );
    if (!SHA256_PATTERN.test(artifactDigest)) {
      throw new Error(`${label}.sha256 must be a lowercase SHA-256 digest.`);
    }
    if (!Array.isArray(carrier.surfaces) || carrier.surfaces.length === 0) {
      throw new Error(`${label}.surfaces must be a non-empty array.`);
    }
    const surfaces = carrier.surfaces.map((surface, surfaceIndex) => {
      const parsed = assertNonEmptyString(
        surface,
        `${label}.surfaces[${surfaceIndex}]`,
      );
      if (!SURFACE_NAMES.includes(parsed)) {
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
      !artifact ||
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
        if (surfaceName === 'backendFederation') {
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
        !surfaceCarriers.every(carrier => paths.includes(carrier.logicalPath))
      ) {
        throw new Error(
          `${surfaceName} carrier metadata does not exactly cover its executable release artifacts.`,
        );
      }
      return [surfaceName, surfaceCarriers];
    }),
  );
}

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
  const ui = assertReleaseEnvelopeRendererBinding(envelope, {
    label: 'envelope',
    expectedAppId: options.expectedAppId,
    expectedRendererIdentity: options.expectedRendererIdentity,
    expectedRendererProfile: options.expectedRendererProfile,
  });
  if (envelope.target !== expectedTarget) {
    throw new Error(
      `Expected ${expectedTarget} release envelope; received ${String(envelope.target)}.`,
    );
  }
  const identity = assertIdentity(envelope.identity);
  if (!Array.isArray(envelope.artifacts) || envelope.artifacts.length === 0) {
    throw new Error('envelope.artifacts must contain at least one artifact.');
  }
  const artifacts = envelope.artifacts.map((value, index) =>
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

  const surfaces = assertRecord(envelope.surfaces, 'envelope.surfaces');
  assertExactKeys(
    surfaces,
    [
      'uiClient',
      'ssr',
      'apiBackend',
      ...(Object.hasOwn(surfaces, 'backendFederation')
        ? ['backendFederation']
        : []),
    ],
    'envelope.surfaces',
  );
  const backendFederation = Object.hasOwn(surfaces, 'backendFederation')
    ? assertRecord(
        surfaces.backendFederation,
        'envelope.surfaces.backendFederation',
      )
    : undefined;
  if (backendFederation) {
    assertExactKeys(
      backendFederation,
      ['manifest', 'container'],
      'envelope.surfaces.backendFederation',
    );
  }
  const normalizedSurfaces = {
    uiClient: assertSortedUniquePaths(
      surfaces.uiClient,
      'envelope.surfaces.uiClient',
      true,
    ),
    ssr: assertSortedUniquePaths(surfaces.ssr, 'envelope.surfaces.ssr', true),
    apiBackend: assertSortedUniquePaths(
      surfaces.apiBackend,
      'envelope.surfaces.apiBackend',
      true,
    ),
    ...(backendFederation
      ? {
          backendFederation: {
            manifest: normalizeLogicalPath(
              backendFederation.manifest,
              'envelope.surfaces.backendFederation.manifest',
            ),
            container: normalizeLogicalPath(
              backendFederation.container,
              'envelope.surfaces.backendFederation.container',
            ),
          },
        }
      : {}),
  };
  if (
    normalizedSurfaces.uiClient.length > 0 !==
    normalizedSurfaces.ssr.length > 0
  ) {
    throw new Error(
      'envelope.surfaces.uiClient and ssr must be declared together.',
    );
  }
  if (
    normalizedSurfaces.apiBackend.length === 0 &&
    (backendFederation || normalizedSurfaces.uiClient.length === 0)
  ) {
    throw new Error(
      'envelope.surfaces.apiBackend must contain at least one artifact path.',
    );
  }
  if (normalizedSurfaces.apiBackend.length > 0 && !backendFederation) {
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
    backendFederation: normalizedSurfaces.backendFederation
      ? [
          normalizedSurfaces.backendFederation.manifest,
          normalizedSurfaces.backendFederation.container,
        ]
      : [],
  };
  const carriersBySurface = readAndVerifyIdentityCarriers({
    artifactByPath,
    identity,
    options,
    outputRoot,
    surfacePaths,
  });
  const surfaceEvidence = {};
  for (const [surfaceName, paths] of Object.entries(surfacePaths)) {
    const surfaceArtifacts = paths.map(logicalPath => {
      const artifact = artifactByPath.get(logicalPath);
      if (!artifact) {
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
    const carrierPaths = carriersBySurface[surfaceName].map(
      carrier => carrier.logicalPath,
    );
    surfaceEvidence[surfaceName] = {
      artifactCount: surfaceArtifacts.length,
      artifacts: surfaceArtifacts,
      carrierPaths,
      compiledArtifactCount: compiledArtifacts.length,
      digest: digestCanonical(surfaceArtifacts),
      identity,
    };
  }

  const payload = {
    schemaVersion: envelope.schemaVersion,
    kind: envelope.kind,
    target: envelope.target,
    identity,
    ...(ui ? { ui } : {}),
    artifacts,
    surfaces: normalizedSurfaces,
  };
  const envelopeDigest = assertNonEmptyString(
    envelope.envelopeDigest,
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
      { label: artifact.logicalPath, expectedAppId: options.expectedAppId },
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
    ...(ui ? { ui } : {}),
    surfaces: surfaceEvidence,
    target: expectedTarget,
  };
}

function captureAppOutput(workspace, app, target, forbiddenIdentity) {
  const outputRoot = path.join(workspace, app.path, '.output');
  const tree = createTreeSnapshot(outputRoot);
  const envelope = readAndVerifyEnvelope(outputRoot, target, {
    expectedAppId: app.id,
    forbiddenIdentity,
  });
  if (app.kind === 'vertical' && !envelope) {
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
    envelope: envelope ?? { present: false },
    tree,
  };
}

function assertIdentityAtRevision(output, revision, label) {
  if (!output.envelope || output.envelope.present === false) {
    return;
  }
  if (output.envelope.identity.sourceRevision !== revision) {
    throw new Error(
      `${label} sourceRevision must be ${revision}; received ${output.envelope.identity.sourceRevision}.`,
    );
  }
}

function assertByteIdentical(before, after, label) {
  if (
    canonicalSerialize(before.tree.entries) !==
    canonicalSerialize(after.tree.entries)
  ) {
    throw new Error(`${label} final output bytes changed unexpectedly.`);
  }
  const beforeEnvelope = before.envelope;
  const afterEnvelope = after.envelope;
  if (
    (beforeEnvelope.present === false) !==
    (afterEnvelope.present === false)
  ) {
    throw new Error(`${label} release-envelope presence changed unexpectedly.`);
  }
  if (
    beforeEnvelope.present !== false &&
    (beforeEnvelope.envelopeFile.sha256 !== afterEnvelope.envelopeFile.sha256 ||
      beforeEnvelope.envelopeDigest !== afterEnvelope.envelopeDigest)
  ) {
    throw new Error(`${label} release envelope changed unexpectedly.`);
  }
  return {
    byteIdentical: true,
    envelopeIdentical: true,
    treeDigest: before.tree.treeDigest,
    ...(beforeEnvelope.present === false
      ? {}
      : { envelopeDigest: beforeEnvelope.envelopeDigest }),
  };
}

function assertChangedVerticalRotated(before, after, revisions, label) {
  const beforeEnvelope = before.envelope;
  const afterEnvelope = after.envelope;
  if (beforeEnvelope.present === false || afterEnvelope.present === false) {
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
  for (const field of ['unitId', 'releaseVersion']) {
    if (beforeEnvelope.identity[field] !== afterEnvelope.identity[field]) {
      throw new Error(`${label} identity.${field} changed unexpectedly.`);
    }
  }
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
    ...(beforeEnvelope.ui ? { beforeUi: beforeEnvelope.ui } : {}),
    ...(afterEnvelope.ui ? { afterUi: afterEnvelope.ui } : {}),
    surfaces,
  };
}

function compareTargetSnapshots({
  target,
  baseline,
  changed,
  apps,
  revisions,
}) {
  for (const app of Object.values(apps)) {
    assertIdentityAtRevision(
      baseline[app.id],
      revisions.baseline,
      `${target} C0 ${app.id}`,
    );
  }
  assertIdentityAtRevision(
    changed[apps.changed.id],
    revisions.changed,
    `${target} C1 ${apps.changed.id}`,
  );
  return {
    target,
    changed: assertChangedVerticalRotated(
      baseline[apps.changed.id],
      changed[apps.changed.id],
      revisions,
      `${target} ${apps.changed.id}`,
    ),
    shell: assertByteIdentical(
      baseline[apps.shell.id],
      changed[apps.shell.id],
      `${target} ${apps.shell.id}`,
    ),
    sibling: assertByteIdentical(
      baseline[apps.sibling.id],
      changed[apps.sibling.id],
      `${target} ${apps.sibling.id}`,
    ),
  };
}

function assertCrossTargetIdentity(nodeChanged, cloudflareChanged) {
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
    ...(renderer ? { renderer } : {}),
    nodeIdentity,
    cloudflareIdentity,
    nodeEnvelopeDigest: nodeChanged.envelope.envelopeDigest,
    cloudflareEnvelopeDigest: cloudflareChanged.envelope.envelopeDigest,
  };
}

function visibleHtmlText(html) {
  return html
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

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
  const apiPrefix = assertNonEmptyString(api.prefix, `${label} API prefix`);
  const apiStem = assertNonEmptyString(api.stem, `${label} API stem`);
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
    if (!response.ok) {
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
  if (
    !ui.body.includes(`data-modern-boundary-id="${boundaryId}"`) ||
    !ui.body.includes(`data-modern-mf-expose="${WIDGET_EXPOSE}"`)
  ) {
    throw new Error(
      `${label} shell did not SSR the native federated ${WIDGET_EXPOSE} boundary.`,
    );
  }
  const renderedText = visibleHtmlText(ui.body);
  if (!renderedText.includes(expectedUiValue)) {
    throw new Error(
      `${label} did not visibly render the exact expected C1 UI value.`,
    );
  }

  const apiBody = parseMaybeJson(apiResponse.body);
  const firstItem = apiBody?.items?.[0];
  if (firstItem?.title !== expectedApiValue) {
    throw new Error(`${label} did not serve the exact expected C1 API value.`);
  }
  const marker = assertRuntimeMarker(firstItem.marker, identity, label);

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
        value: firstItem.title,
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
  return targets;
}

function requiredSmokeTarget(targets, appId) {
  const target = targets.find(candidate => candidate.app.id === appId);
  if (!target) {
    throw new Error(`Browser-smoke contract is missing app ${appId}.`);
  }
  return target;
}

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
  const startAndWait = async (targets, requireManifest) => {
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
        requireManifest,
        serverExit: server.exited,
        serverLogPath: server.logPath,
        timeoutMs,
      });
    }
  };

  for (const layer of startup.remoteLayers) {
    await startAndWait(layer, true);
  }
  await startAndWait(startup.shells, false);
}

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
      ...(operationalDiagnosticDirectory(workspace)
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
    failure = failure
      ? new AggregateError(
          [failure, ...stopFailures],
          'Node behavior proof and server cleanup both failed.',
        )
      : new AggregateError(
          stopFailures,
          'Failed to stop Node operational-independence servers.',
        );
  }
  if (failure) {
    throw failure;
  }
  return result;
}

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
    failure = failure
      ? new AggregateError(
          [failure, stopError],
          'Workerd behavior proof and server cleanup both failed.',
        )
      : stopError;
  }
  if (failure) {
    throw failure;
  }
  return result;
}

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
      target === 'node' ? 'build' : 'cloudflare:build',
    ],
  };
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: options.capture ? 'utf8' : undefined,
    env: options.env ?? process.env,
    stdio: options.capture ? 'pipe' : ['ignore', 2, 2],
  });
  if (result.error) {
    throw result.error;
  }
  const allowedExitCodes = options.allowedExitCodes ?? [0];
  if (!allowedExitCodes.includes(result.status)) {
    const detail = options.capture
      ? `\n${String(result.stderr || result.stdout).trim()}`
      : '';
    throw new Error(
      `Command failed (${String(result.status)}): ${[command, ...args].join(' ')}${detail}`,
    );
  }
  return {
    exitCode: result.status,
    stdout: options.capture ? result.stdout.trim() : '',
  };
}

function createOperationalProcessEnv(packageManagerEnv = {}) {
  const env = { ...process.env, ...packageManagerEnv };
  delete env.ULTRAMODERN_SOURCE_REVISION;
  delete env.MODERNJS_DEPLOY;
  return env;
}

function git(workspace, args, options = {}) {
  return runProcess('git', args, {
    cwd: workspace,
    capture: true,
    env: options.env,
    allowedExitCodes: options.allowedExitCodes,
  });
}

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
    !topology?.shell ||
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

function readTopologyApps(workspace, ids) {
  const topologyApps = readCanonicalTopologyApps(workspace);
  const resolve = (id, expectedKind) => {
    const app = topologyApps.find(candidate => candidate?.id === id);
    if (!app) {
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
// topology app's C0 artifacts. Full-stack MicroVerticals prove coverage
// through a parseable release envelope on the requested target; the shell
// (and any other non-vertical app) emits no MicroVertical envelope by design
// (the backend-federation gate in app-tools framework-output returns before
// writing one), so its coverage is proven by non-empty .output artifacts.
function assertBaselineBuildCoverage(workspace, target) {
  const topologyApps = readCanonicalTopologyApps(workspace);
  let verticalCount = 0;
  for (const app of topologyApps) {
    const appId = assertNonEmptyString(app?.id, 'topology app id');
    const appPath = normalizeLogicalPath(app?.path, `${appId}.path`);
    const outputRoot = path.join(workspace, appPath, '.output');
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
      verticalCount += 1;
    } else if (
      !fs.existsSync(outputRoot) ||
      fs.readdirSync(outputRoot).length === 0
    ) {
      throw new Error(
        `C0 ${target} build left ${appId} without .output artifacts.`,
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

function removeOutputs(workspace, apps, roles) {
  for (const role of roles) {
    fs.rmSync(path.join(workspace, apps[role].path, '.output'), {
      recursive: true,
      force: true,
    });
  }
}

function captureApps(workspace, apps, target, forbiddenIdentities = {}) {
  return Object.fromEntries(
    Object.values(apps).map(app => [
      app.id,
      captureAppOutput(workspace, app, target, forbiddenIdentities[app.id]),
    ]),
  );
}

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

function restoreCheckout(workspace, original, env) {
  const currentHead = git(workspace, ['rev-parse', 'HEAD'], { env }).stdout;
  if (original.branch) {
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

function writeEvidence(outputPath, evidence) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(evidence, null, 2)}\n`);
  fs.renameSync(temporaryPath, outputPath);
}

// Snapshots the C0 artifacts an acceptance build just produced. The proof
// never rebuilds C0: it compares C1 against exactly these bytes, so the
// snapshot must be taken on a clean C0 checkout before anything else runs.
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
  if (diagnosticDir)
    captureRuntimeDiagnostic({
      workspace: root,
      app: apps.changed,
      directory: diagnosticDir,
      phase: `C0-${target}`,
    });
  return {
    target,
    workspace: root,
    revision,
    apps,
    outputs: captureApps(root, apps, target),
  };
}

function operationalDiagnosticDirectory(workspace) {
  const directory = process.env.ULTRAMODERN_ERP_DIAGNOSTICS_DIR;
  if (!directory) return undefined;
  const temporary = process.env.RUNNER_TEMP;
  if (
    !temporary ||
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

function captureDiagnosticLog(source, destination) {
  const text = fs
    .readFileSync(source, 'utf8')
    .replace(/\bhttps?:\/\/\S+/giu, '[URL omitted]')
    .replace(/\b(?:cookie|set-cookie)\s*:[^\n]*/giu, 'Cookie: [REDACTED]');
  fs.writeFileSync(destination, boundFailureEvidence(text, 65_536));
}

function captureRuntimeDiagnostic({ workspace, app, directory, phase }) {
  const source = path.join(workspace, app.path);
  const destination = path.join(directory, phase);
  const output = path.join(source, '.output');
  const owner = fs.realpathSync(path.dirname(workspace));
  const omitted = [];
  const links = [];
  const copied = new Map();
  const excluded = name =>
    name.startsWith('.env') ||
    ['.npmrc', '.pnpmrc', '.cache', '.git'].includes(name);
  fs.mkdirSync(destination, { recursive: true });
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
    if (copied.has(real)) {
      fs.symlinkSync(
        path.relative(path.dirname(target), copied.get(real)) || '.',
        target,
      );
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

function diagnosticResponseStructure(body) {
  const scripts = [
    ...body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu),
  ];
  let ssr;
  for (const match of scripts) {
    const payload = /id=["']__MODERN_SSR_DATA__["']/u.test(match[0])
      ? match[1]
      : match[1].match(/^\s*window\._SSR_DATA\s*=\s*([\s\S]*?)\s*;?\s*$/u)?.[1];
    if (!payload || payload.length > 1_048_576) continue;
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
        ].filter(match => match[1].toLowerCase() === tag).length,
      ]),
    ),
    ...(ssr ? { ssr } : {}),
  };
}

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
    removeOutputs(workspace, apps, ['changed']);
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
    const changed = captureApps(workspace, apps, target, {
      [apps.changed.id]: baseline.outputs[apps.changed.id].envelope.identity,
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
      identity: changed[apps.changed.id].envelope.identity,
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
    if (diagnosticDir) {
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
        });
      } catch (diagnosticError) {
        console.error(
          'ERP diagnostic capture failed:',
          boundFailureEvidence(diagnosticError.message, 512),
        );
      }
    }
  } finally {
    fs.rmSync(runtimeArtifactDir, { recursive: true, force: true });
    try {
      restoreCheckout(workspace, original, processEnv);
    } catch (restoreError) {
      failure = failure
        ? new AggregateError(
            [failure, restoreError],
            'Proof and checkout restoration both failed.',
          )
        : restoreError;
    }
  }
  if (failure) {
    throw failure;
  }
  return { target, workspace, apps, transition, proof };
}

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
      node.proof.changed[apps.changed.id],
      cloudflare.proof.changed[apps.changed.id],
    ),
    result: 'pass',
  };
  if (out) {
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
