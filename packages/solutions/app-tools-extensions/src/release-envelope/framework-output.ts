import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  assertRendererProfileCompatibility,
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  isUltramodernBuildArtifact,
  type RendererProfile,
  ULTRAMODERN_BUILD_ARTIFACT_FILE,
  ULTRAMODERN_BUILD_ARTIFACT_PATH,
  type UltramodernBuildArtifact,
} from '@modern-js/backend-federation-contracts';
import { readBuildIdentity } from '../backend-federation-build/config';
import {
  resolveTopologyApp,
  resolveTopologyDeliveryUnit,
  resolveTopologyReleaseRole,
  resolveWorkerDeliveryUnitStamp,
} from '../cloudflare/delivery-unit';
import type { CloudflarePublication } from '../cloudflare/publication';
import { isRecord } from '../cloudflare/utils';
import {
  classifyFrameworkOutput,
  DECLARED_PUBLIC_ASSET_RUNTIME,
  type FrameworkClassification,
  type FrameworkProfile,
  PUBLIC_BUILD_ARTIFACT_PATH,
} from './framework-classification';
import {
  fileDigest,
  isFilesystemPathInside,
  isMissingPathError,
  pathPresent,
  readJson,
} from './framework-files';
import { assertStagedBindings } from './framework-staging';
import {
  canonicalSerializeMicroVerticalReleaseEnvelope,
  createMicroVerticalReleaseEnvelope,
  verifyMicroVerticalReleaseEnvelope,
} from './index';
import {
  type MicroVerticalReleaseArtifact,
  type MicroVerticalReleaseIdentity,
  type MicroVerticalReleaseSurfaces,
  type MicroVerticalReleaseTarget,
  type MicroVerticalReleaseUi,
  type ReleaseEnvelope,
  SHELL_RELEASE_ENVELOPE_KIND,
  type StaticReleaseMode,
} from './types';

export const MICROVERTICAL_RELEASE_ENVELOPE_PATH =
  'release/microvertical-release-envelope.json';
export const MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH =
  'release/microvertical-release-identity-carriers.json';

const MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_KIND =
  'ultramodern-release-identity-carriers';
const MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_SCHEMA_VERSION = 1;

const resolveSafeReleaseEnvelopePath = async ({
  artifactRoot,
  createDirectory,
}: {
  artifactRoot: string;
  createDirectory: boolean;
}): Promise<string | undefined> => {
  const resolvedRoot = path.resolve(artifactRoot);
  if (!(await fs.lstat(resolvedRoot)).isDirectory())
    throw new Error(
      '[ultramodern-release-envelope] Expected a real artifact root.',
    );
  const realRoot = await fs.realpath(resolvedRoot);
  const releaseDirectory = path.join(resolvedRoot, 'release');
  let releaseStat;
  try {
    releaseStat = await fs.lstat(releaseDirectory);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    if (!createDirectory) {
      return undefined;
    }
    await fs.mkdir(releaseDirectory);
    releaseStat = await fs.lstat(releaseDirectory);
  }
  if (releaseStat.isSymbolicLink() || !releaseStat.isDirectory()) {
    throw new Error(
      '[ultramodern-release-envelope] release must be a real directory inside artifactRoot, not a symlink or file.',
    );
  }
  const realReleaseDirectory = await fs.realpath(releaseDirectory);
  if (!isFilesystemPathInside(realRoot, realReleaseDirectory)) {
    throw new Error(
      '[ultramodern-release-envelope] release directory resolves outside artifactRoot.',
    );
  }

  const envelopePath = path.join(
    releaseDirectory,
    path.basename(MICROVERTICAL_RELEASE_ENVELOPE_PATH),
  );
  try {
    const envelopeStat = await fs.lstat(envelopePath);
    if (envelopeStat.isSymbolicLink() || !envelopeStat.isFile()) {
      throw new Error(
        '[ultramodern-release-envelope] release envelope must be a real file inside artifactRoot, not a symlink or directory.',
      );
    }
    const realEnvelopePath = await fs.realpath(envelopePath);
    if (!isFilesystemPathInside(realRoot, realEnvelopePath)) {
      throw new Error(
        '[ultramodern-release-envelope] release envelope resolves outside artifactRoot.',
      );
    }
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    if (!createDirectory) {
      return undefined;
    }
  }
  return envelopePath;
};

const writeReleaseEnvelope = async (
  artifactRoot: string,
  envelope: ReleaseEnvelope,
) => {
  const envelopePath = await resolveSafeReleaseEnvelopePath({
    artifactRoot,
    createDirectory: true,
  });
  if (envelopePath === undefined) {
    throw new Error(
      '[ultramodern-release-envelope] could not resolve release envelope path.',
    );
  }
  await fs.writeFile(
    envelopePath,
    `${canonicalSerializeMicroVerticalReleaseEnvelope(envelope)}\n`,
  );
};

const readBuildArtifact = async (
  distDirectory: string,
  requirePromotable = true,
): Promise<UltramodernBuildArtifact | undefined> => {
  const artifactPath = path.join(
    distDirectory,
    ULTRAMODERN_BUILD_ARTIFACT_FILE,
  );
  const artifact = await readJson(artifactPath);
  if (!isUltramodernBuildArtifact(artifact)) {
    throw new Error(
      `[ultramodern-release-envelope] ${ULTRAMODERN_BUILD_ARTIFACT_FILE} is missing or invalid.`,
    );
  }
  if (artifact.deliveryUnit.sourceRevision === 'workspace') {
    // `resolveUltramodernSourceRevision` deliberately labels a dirty or
    // non-Git checkout `workspace` so development stays usable; only a
    // promotion may not carry that identity. A plain `modern build` is the
    // development path, so it skips the envelope instead of failing the
    // build. The deploy path still asks for a promotable artifact, which is
    // where the release gate belongs.
    if (!requirePromotable) {
      return undefined;
    }
    throw new Error(
      '[ultramodern-release-envelope] sourceRevision "workspace" cannot produce a promotable envelope.',
    );
  }
  return artifact;
};

const assertIdentityBlock = (
  value: unknown,
  identity: MicroVerticalReleaseIdentity,
  location: string,
  includeReleaseVersion: boolean,
) => {
  if (!isRecord(value)) {
    throw new Error(
      `[ultramodern-release-envelope] ${location} is missing delivery identity.`,
    );
  }
  const expected = {
    unitId: identity.unitId,
    buildMarker: identity.buildMarker,
    sourceRevision: identity.sourceRevision,
    ...(includeReleaseVersion
      ? { version: identity.releaseVersion }
      : undefined),
  };
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (value[field] !== expectedValue) {
      throw new Error(
        `[ultramodern-release-envelope] ${location}.${field} must match ${expectedValue}; received ${String(value[field])}.`,
      );
    }
  }
};

const readBackendManifest = async (
  distDirectory: string,
  identity: MicroVerticalReleaseIdentity,
) => {
  const manifest = await readJson(
    path.join(distDirectory, BACKEND_FEDERATION_MANIFEST_FILE),
  );
  if (!isRecord(manifest) || !isRecord(manifest['backendFederation'])) {
    throw new Error(
      '[ultramodern-release-envelope] backend federation manifest is missing backendFederation metadata.',
    );
  }
  assertIdentityBlock(
    manifest['backendFederation']['deliveryUnit'],
    identity,
    'backendFederation.deliveryUnit',
    true,
  );
  const versionBoundary = manifest['backendFederation']['versionBoundary'];
  assertIdentityBlock(
    isRecord(versionBoundary) ? versionBoundary['deliveryUnit'] : undefined,
    identity,
    'backendFederation.versionBoundary.deliveryUnit',
    false,
  );
};

type ReleaseIdentityCarrierPaths = FrameworkClassification['carrierPaths'];

const identityCarrierMetadata = (
  artifactRoot: string,
  identity: MicroVerticalReleaseIdentity,
  carrierPaths: ReleaseIdentityCarrierPaths,
) => {
  const surfacesByPath = new Map<string, Set<string>>();
  for (const [surface, logicalPaths] of Object.entries(carrierPaths)) {
    for (const logicalPath of logicalPaths) {
      const surfaces = surfacesByPath.get(logicalPath) ?? new Set<string>();
      surfaces.add(surface);
      surfacesByPath.set(logicalPath, surfaces);
    }
  }
  return Promise.all(
    [...surfacesByPath]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([logicalPath, surfaces]) =>
        fileDigest(artifactRoot, logicalPath).then(digest => {
          if (digest.byteLength === 0)
            throw new Error(
              `[ultramodern-release-envelope] Empty release identity carrier: ${logicalPath}.`,
            );
          return {
            logicalPath,
            ...digest,
            surfaces: [...surfaces].sort((left, right) =>
              left.localeCompare(right),
            ),
          };
        }),
      ),
  ).then(carriers => ({
    schemaVersion: MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_SCHEMA_VERSION,
    kind: MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_KIND,
    identity,
    carriers,
  }));
};

const writeReleaseIdentityCarrierMetadata = async (
  artifactRoot: string,
  identity: MicroVerticalReleaseIdentity,
  carrierPaths: ReleaseIdentityCarrierPaths,
) => {
  const metadata = await identityCarrierMetadata(
    artifactRoot,
    identity,
    carrierPaths,
  );
  const releaseEnvelopePath = await resolveSafeReleaseEnvelopePath({
    artifactRoot,
    createDirectory: true,
  });
  if (releaseEnvelopePath === undefined) {
    throw new Error(
      '[ultramodern-release-envelope] could not resolve private release metadata directory.',
    );
  }
  const metadataPath = path.join(
    path.dirname(releaseEnvelopePath),
    path.basename(MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH),
  );
  try {
    const metadataStat = await fs.lstat(metadataPath);
    if (metadataStat.isSymbolicLink() || !metadataStat.isFile()) {
      throw new Error(
        '[ultramodern-release-envelope] release identity carrier metadata must be a real file inside artifactRoot.',
      );
    }
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  await fs.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
};

const releaseEnvelopeSurfaces = (
  surfaces: MicroVerticalReleaseSurfaces,
  shellConsumer: boolean,
) => {
  if (!shellConsumer) {
    return { surfaces };
  }
  const { uiClient, ssr, apiBackend } = surfaces;
  return {
    kind: SHELL_RELEASE_ENVELOPE_KIND,
    surfaces: { uiClient, ssr, apiBackend },
  };
};

/**
 * A Shell publishes no backend federation pair, so no producer restamps its
 * identity. Its finalized build artifact (stamped by the renderer build from the
 * declared delivery unit) must belong to this app; the build-artifact contract
 * requires every identity record to carry that one stamped identity.
 */
const assertShellBuildIdentity = async (
  appDirectory: string,
  distDirectory: string,
) => {
  const source = await readBuildIdentity(appDirectory);
  const finalized = (await pathPresent(
    path.join(distDirectory, ULTRAMODERN_BUILD_ARTIFACT_FILE),
  ))
    ? await resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory)
    : undefined;
  if (
    source.artifact === undefined ||
    finalized === undefined ||
    finalized.unitId !== source.unitId
  ) {
    throw new Error(
      '[ultramodern-release-envelope] Shell is missing its native compiled delivery-unit identity.',
    );
  }
};

export const emitFrameworkMicroVerticalReleaseEnvelope = async ({
  apiOnly,
  appDirectory,
  distDirectory,
  requirePromotable = true,
  expectedRendererProfile,
  role,
  target,
  mode = target === 'node' ? 'node' : 'worker',
}: {
  apiOnly: boolean;
  appDirectory?: string;
  distDirectory: string;
  requirePromotable?: boolean;
  expectedRendererProfile?: RendererProfile;
  role?: 'microvertical' | 'shell';
  mode?: StaticReleaseMode;
  target: MicroVerticalReleaseTarget;
}): Promise<ReleaseEnvelope | undefined> => {
  const declaredRole =
    appDirectory !== undefined && appDirectory !== ''
      ? await resolveTopologyReleaseRole(appDirectory)
      : undefined;
  if (
    role !== undefined &&
    declaredRole !== undefined &&
    role !== declaredRole
  ) {
    throw new Error(
      '[ultramodern-release-envelope] Configured release role disagrees with the declared topology app.',
    );
  }
  const shellConsumer = (declaredRole ?? role ?? 'microvertical') === 'shell';
  const backendManifestPath = path.join(
    distDirectory,
    BACKEND_FEDERATION_MANIFEST_FILE,
  );
  const backendContainerPath = path.join(
    distDirectory,
    BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  );
  const [hasBackendManifest, hasBackendContainer] = await Promise.all([
    pathPresent(backendManifestPath),
    pathPresent(backendContainerPath),
  ]);
  if (shellConsumer) {
    if (
      apiOnly ||
      hasBackendManifest ||
      hasBackendContainer ||
      appDirectory === undefined ||
      appDirectory === ''
    ) {
      throw new Error(
        '[ultramodern-release-envelope] Shell requires a full-stack application source and cannot declare a backend federation producer.',
      );
    }
    await assertShellBuildIdentity(appDirectory, distDirectory);
  } else if (!apiOnly && !hasBackendManifest && !hasBackendContainer) {
    const source =
      appDirectory !== undefined && appDirectory !== ''
        ? path.join(appDirectory, ULTRAMODERN_BUILD_ARTIFACT_PATH)
        : undefined;
    const participationPaths = [
      path.join(distDirectory, ULTRAMODERN_BUILD_ARTIFACT_FILE),
      backendManifestPath,
      backendContainerPath,
      ...(source !== undefined
        ? [source, source.replace(/\.json$/u, '.ts')]
        : []),
    ];
    const hasParticipationEntry = (
      await Promise.all(participationPaths.map(pathPresent))
    ).some(Boolean);
    if (
      !hasParticipationEntry &&
      (appDirectory === undefined ||
        appDirectory === '' ||
        (await resolveTopologyDeliveryUnit(appDirectory)) === undefined)
    )
      return undefined;
  }
  const buildArtifact = await readBuildArtifact(
    distDirectory,
    requirePromotable,
  );
  const declared =
    appDirectory !== undefined &&
    appDirectory !== '' &&
    buildArtifact !== undefined
      ? await resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory)
      : undefined;
  const uiOnly =
    declared?.surfaces.ui !== undefined && declared.surfaces.api === undefined;
  if (uiOnly && (apiOnly || hasBackendManifest || hasBackendContainer))
    throw new Error(
      '[ultramodern-release-envelope] UI-only application cannot declare API-only configuration or backend federation output.',
    );
  if (
    !hasBackendManifest &&
    !hasBackendContainer &&
    !apiOnly &&
    buildArtifact === undefined
  )
    return undefined;
  if (
    !shellConsumer &&
    !uiOnly &&
    (!hasBackendManifest || !hasBackendContainer)
  ) {
    throw new Error(
      '[ultramodern-release-envelope] MicroVertical backend federation manifest and container must be emitted together.',
    );
  }

  if (buildArtifact === undefined) {
    return undefined;
  }
  if (
    appDirectory !== undefined &&
    appDirectory !== '' &&
    declaredRole !== undefined
  ) {
    const expected = await resolveTopologyDeliveryUnit(appDirectory);
    if (
      expected?.sourceRevision !== buildArtifact.deliveryUnit.sourceRevision ||
      expected.buildMarker !== buildArtifact.deliveryUnit.buildMarker
    )
      throw new Error(
        '[ultramodern-release-envelope] Compiled sourceRevision or buildMarker differs from the declared delivery unit. Rebuild before sealing.',
      );
  }
  const builtUi = buildArtifact.surfaces.ui;
  if (Boolean(builtUi) === apiOnly) {
    throw new Error(
      '[ultramodern-release-envelope] build artifact UI surface must match the configured application surface.',
    );
  }
  if (expectedRendererProfile !== undefined) {
    assertRendererProfileCompatibility(
      expectedRendererProfile,
      builtUi?.rendererProfile,
    );
  }
  const ui: MicroVerticalReleaseUi | undefined =
    builtUi !== undefined
      ? {
          rendererIdentity: builtUi.rendererIdentity,
          rendererProfile: builtUi.rendererProfile,
          routerBindings: builtUi.routerBindings,
        }
      : undefined;
  const identity = {
    unitId: buildArtifact.deliveryUnit.unitId,
    buildMarker: buildArtifact.deliveryUnit.buildMarker,
    sourceRevision: buildArtifact.deliveryUnit.sourceRevision,
    releaseVersion: buildArtifact.deliveryUnit.version,
  };
  if (!shellConsumer && !uiOnly) {
    await readBackendManifest(distDirectory, identity);
  }
  const profile: FrameworkProfile = {
    target,
    mode,
    shellConsumer,
    apiOnly,
    uiOnly,
    identity,
    ...(ui === undefined ? {} : { ui }),
  };
  const topologyApp =
    appDirectory !== undefined &&
    appDirectory !== '' &&
    declaredRole !== undefined
      ? (await resolveTopologyApp(appDirectory))?.app
      : undefined;
  const classification = await classifyFrameworkOutput({
    root: distDirectory,
    phase: 'build',
    profile,
    ...(topologyApp !== undefined ? { topologyApp } : {}),
  });
  return sealFrameworkOutput(distDirectory, profile, classification);
};

function sealFrameworkOutput(
  root: string,
  profile: FrameworkProfile,
  classification: FrameworkClassification,
) {
  const { target, identity, ui, shellConsumer } = profile;
  const { runtimes, surfaces, carrierPaths } = classification;
  const artifacts = [...runtimes].map(([logicalPath, runtime]) => ({
    logicalPath,
    runtime,
  }));
  artifacts.push({
    logicalPath: MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
    runtime: 'release-identity-metadata',
  });
  return writeReleaseIdentityCarrierMetadata(root, identity, carrierPaths)
    .then(() =>
      createMicroVerticalReleaseEnvelope({
        artifactRoot: root,
        target,
        identity,
        ...(ui !== undefined ? { ui } : {}),
        artifacts,
        ...releaseEnvelopeSurfaces(surfaces, shellConsumer),
      }),
    )
    .then(envelope =>
      verifyBuildArtifactCarriers(root, envelope)
        .then(() => writeReleaseEnvelope(root, envelope))
        .then(() => envelope),
    );
}

export const readFrameworkMicroVerticalReleaseEnvelope = async ({
  artifactRoot,
  expectedTarget,
  logicalPathForArtifact,
  expectedRendererProfile,
  required = false,
}: {
  artifactRoot: string;
  expectedTarget?: MicroVerticalReleaseTarget;
  logicalPathForArtifact?: (artifact: MicroVerticalReleaseArtifact) => string;
  expectedRendererProfile?: RendererProfile;
  required?: boolean;
}): Promise<ReleaseEnvelope | undefined> => {
  const envelopePath = await resolveSafeReleaseEnvelopePath({
    artifactRoot,
    createDirectory: false,
  });
  if (envelopePath === undefined) {
    if (required) {
      throw new Error(
        `[ultramodern-release-envelope] required envelope is missing at ${MICROVERTICAL_RELEASE_ENVELOPE_PATH}.`,
      );
    }
    return undefined;
  }
  const envelope = await verifyMicroVerticalReleaseEnvelope(
    await readJson(envelopePath),
    {
      artifactRoot,
      ...(expectedTarget !== undefined ? { expectedTarget } : {}),
      ...(logicalPathForArtifact !== undefined
        ? { logicalPathForArtifact }
        : {}),
      ...(expectedRendererProfile !== undefined
        ? { expectedRendererProfile }
        : {}),
    },
  );
  await verifyBuildArtifactCarriers(
    artifactRoot,
    envelope,
    logicalPathForArtifact,
  );
  return envelope;
};

const verifyBuildArtifactCarriers = async (
  artifactRoot: string,
  envelope: ReleaseEnvelope,
  logicalPathForArtifact?: (artifact: MicroVerticalReleaseArtifact) => string,
) => {
  const carriers = envelope.artifacts.filter(
    artifact =>
      artifact.logicalPath === ULTRAMODERN_BUILD_ARTIFACT_FILE ||
      artifact.logicalPath === PUBLIC_BUILD_ARTIFACT_PATH,
  );
  if (carriers.length === 0) {
    throw new Error(
      '[ultramodern-release-envelope] immutable build artifact must be bound to the release envelope.',
    );
  }
  for (const artifact of carriers) {
    if (
      artifact.kind !== 'file' ||
      artifact.runtime !== 'release-identity-metadata'
    ) {
      throw new Error(
        '[ultramodern-release-envelope] immutable build artifact must be a real file with runtime "release-identity-metadata".',
      );
    }
    const logicalPath =
      logicalPathForArtifact?.(artifact) ?? artifact.logicalPath;
    const built = await readJson(path.join(artifactRoot, logicalPath));
    if (!isUltramodernBuildArtifact(built)) {
      throw new Error(
        '[ultramodern-release-envelope] bound build artifact is invalid.',
      );
    }
    assertIdentityBlock(
      built.deliveryUnit,
      envelope.identity,
      'buildArtifact.deliveryUnit',
      true,
    );
    if (Boolean(built.surfaces.ui) !== Boolean(envelope.ui)) {
      throw new Error(
        '[ultramodern-release-envelope] bound build artifact UI surface differs from the release envelope.',
      );
    }
    if (envelope.ui !== undefined && built.surfaces.ui !== undefined) {
      if (
        !isDeepStrictEqual(
          envelope.ui.routerBindings,
          built.surfaces.ui.routerBindings,
        )
      ) {
        throw new Error(
          '[ultramodern-release-envelope] buildArtifact.ui.routerBindings differ from the release envelope.',
        );
      }
      assertRendererProfileCompatibility(
        envelope.ui.rendererProfile,
        built.surfaces.ui.rendererProfile,
      );
      for (const field of [
        'renderer',
        'protocolVersion',
        'appId',
        'entryName',
        'buildId',
      ] as const) {
        if (
          envelope.ui.rendererIdentity[field] !==
          built.surfaces.ui.rendererIdentity[field]
        ) {
          throw new Error(
            `[ultramodern-release-envelope] buildArtifact.ui.rendererIdentity.${field} differs from the release envelope.`,
          );
        }
      }
    }
  }
};

function frameworkProfile(
  envelope: ReleaseEnvelope,
  mode?: StaticReleaseMode,
): FrameworkProfile {
  const { target, identity, ui, kind, surfaces } = envelope;
  const shellConsumer = kind === SHELL_RELEASE_ENVELOPE_KIND;
  return {
    target,
    identity,
    shellConsumer,
    mode: mode ?? (target === 'node' ? 'node' : 'worker'),
    apiOnly: ui === undefined,
    uiOnly: !shellConsumer && surfaces.apiBackend.length === 0,
    ...(ui === undefined ? {} : { ui }),
  };
}

/** A valid digest is necessary but does not prove that all required files
 * were inventoried or that the release describes the requested layout. */
function verifyFrameworkOutput(
  root: string,
  envelope: ReleaseEnvelope,
  phase: 'build' | 'staged',
  mode?: StaticReleaseMode,
) {
  const profile = frameworkProfile(envelope, mode);
  const declaredPublicAssets =
    phase === 'staged'
      ? envelope.artifacts
          .filter(file => file.runtime === DECLARED_PUBLIC_ASSET_RUNTIME)
          .map(file => file.logicalPath)
      : [];
  return classifyFrameworkOutput({
    root,
    profile,
    phase,
    declaredPublicAssets,
  }).then(classification => {
    const { surfaces, runtimes, carrierPaths } = classification;
    if (!isDeepStrictEqual(surfaces, envelope.surfaces))
      throw new Error(
        `[ultramodern-release-envelope] Release surfaces do not match the ${phase} ${profile.mode} mode, document or execution evidence.`,
      );
    const metadata = envelope.artifacts.find(
      file => file.logicalPath === MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
    );
    const invalidCarriers = () =>
      new Error(
        '[ultramodern-release-envelope] Release identity carrier metadata differs from the verified surface bytes.',
      );
    if (
      metadata?.kind !== 'file' ||
      metadata.runtime !== 'release-identity-metadata'
    )
      throw invalidCarriers();
    if (
      envelope.artifacts.length !== runtimes.size + 1 ||
      envelope.artifacts.some(
        file =>
          file !== metadata && runtimes.get(file.logicalPath) !== file.runtime,
      )
    )
      throw new Error(
        `[ultramodern-release-envelope] ${phase} release artifacts do not match the required ${profile.mode} file inventory.`,
      );
    return Promise.all([
      readJson(path.join(root, MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH)),
      identityCarrierMetadata(root, envelope.identity, carrierPaths),
    ])
      .then(([recorded, actual]) => {
        if (!isDeepStrictEqual(recorded, actual)) throw invalidCarriers();
        if (surfaces.backendFederation !== undefined)
          return readBackendManifest(
            path.join(root, path.dirname(surfaces.backendFederation.manifest)),
            envelope.identity,
          );
        return undefined;
      })
      .then(() => ({ envelope, profile, classification }));
  });
}

function verifiedBuild(
  distDirectory: string,
  expectedTarget?: MicroVerticalReleaseTarget,
  mode?: StaticReleaseMode,
) {
  return pathPresent(path.join(distDirectory, ULTRAMODERN_BUILD_ARTIFACT_FILE))
    .then(present => (present ? readBuildArtifact(distDirectory) : undefined))
    .then(artifact =>
      readFrameworkMicroVerticalReleaseEnvelope({
        artifactRoot: distDirectory,
        ...(expectedTarget !== undefined ? { expectedTarget } : {}),
        required: artifact !== undefined,
      }),
    )
    .then(envelope =>
      envelope === undefined
        ? undefined
        : verifyFrameworkOutput(distDirectory, envelope, 'build', mode),
    );
}

export const verifyBuildOutputReleaseEnvelope = (
  distDirectory: string,
  expectedTarget?: MicroVerticalReleaseTarget,
  mode?: StaticReleaseMode,
) =>
  verifiedBuild(distDirectory, expectedTarget, mode).then(
    verified => verified?.envelope,
  );

function verifyStagedOutput(outputDirectory: string, mode: StaticReleaseMode) {
  return readFrameworkMicroVerticalReleaseEnvelope({
    artifactRoot: outputDirectory,
    expectedTarget: mode === 'node' ? 'node' : 'cloudflare',
    required: true,
  }).then(envelope =>
    envelope === undefined
      ? undefined
      : verifyFrameworkOutput(outputDirectory, envelope, 'staged', mode).then(
          verified => verified.envelope,
        ),
  );
}

export const verifyNodeReleaseEnvelopeStaging = ({
  outputDirectory,
}: {
  distDirectory?: string;
  outputDirectory: string;
}) => verifyStagedOutput(outputDirectory, 'node');

export const verifyCloudflareReleaseEnvelopeStaging = (
  outputDirectory: string,
  mode: 'worker' | 'assets-only' = 'worker',
) => verifyStagedOutput(outputDirectory, mode);

type StagingOptions = {
  /** Files added by deploy.<target>.publicAssets, relative to outputDirectory. */
  declaredPublicAssets?: readonly string[];
  distDirectory: string;
  outputDirectory: string;
};

function emitStagedOutput(
  { distDirectory, outputDirectory, declaredPublicAssets }: StagingOptions,
  mode: StaticReleaseMode,
  publication?: CloudflarePublication,
) {
  return verifiedBuild(
    distDirectory,
    mode === 'node' ? 'node' : 'cloudflare',
    mode,
  ).then(verified => {
    if (verified === undefined) return undefined;
    const { profile, classification: build, envelope: source } = verified;
    return classifyFrameworkOutput({
      root: outputDirectory,
      phase: 'staged',
      profile,
      declaredPublicAssets:
        declaredPublicAssets ?? publication?.declaredPublicAssets ?? [],
    }).then(staged =>
      assertStagedBindings({
        root: outputDirectory,
        source,
        profile,
        build,
        staged,
        ...(publication !== undefined ? { publication } : {}),
      }).then(() => sealFrameworkOutput(outputDirectory, profile, staged)),
    );
  });
}

export const emitNodeStagedReleaseEnvelope = (options: StagingOptions) =>
  emitStagedOutput(options, 'node');

export const stageCloudflareReleaseEnvelope = ({
  distDirectory,
  outputDirectory,
  mode = 'worker',
}: {
  distDirectory: string;
  outputDirectory: string;
  mode?: 'worker' | 'assets-only';
}) =>
  verifyBuildOutputReleaseEnvelope(distDirectory, 'cloudflare', mode).then(
    source => {
      if (source === undefined) return undefined;
      return pathPresent(outputDirectory)
        .then(present =>
          present
            ? resolveSafeReleaseEnvelopePath({
                artifactRoot: outputDirectory,
                createDirectory: false,
              })
            : undefined,
        )
        .then(existing => {
          if (existing !== undefined)
            throw new Error(
              '[ultramodern-release-envelope] Cloudflare staging contains a stale envelope before final output generation.',
            );
          return source;
        });
    },
  );

export const emitCloudflareStagedReleaseEnvelope = (
  options: StagingOptions & {
    mode?: 'worker' | 'assets-only';
    publication?: CloudflarePublication;
  },
) => emitStagedOutput(options, options.mode ?? 'worker', options.publication);
