import { createHash } from 'node:crypto';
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
  resolveTopologyDeliveryUnit,
  resolveTopologyReleaseRole,
  resolveWorkerDeliveryUnitStamp,
} from '../cloudflare/delivery-unit';
import {
  canonicalSerializeMicroVerticalReleaseEnvelope,
  createMicroVerticalReleaseEnvelope,
  verifyMicroVerticalReleaseEnvelope,
} from './index';
import {
  type MicroVerticalReleaseArtifact,
  type MicroVerticalReleaseArtifactInput,
  type MicroVerticalReleaseIdentity,
  type MicroVerticalReleaseSurfaces,
  type MicroVerticalReleaseTarget,
  type MicroVerticalReleaseUi,
  type ReleaseEnvelope,
  SHELL_RELEASE_ENVELOPE_KIND,
} from './types';

export const MICROVERTICAL_RELEASE_ENVELOPE_PATH =
  'release/microvertical-release-envelope.json';
export const MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH =
  'release/microvertical-release-identity-carriers.json';

const MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_KIND =
  'ultramodern-release-identity-carriers';
const MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_SCHEMA_VERSION = 1;

const COMPILED_MODULE_PATTERN = /\.(?:c|m)?js$/u;
const EFFECT_BFF_WORKER_PATTERN = /^worker\/__modern_bff_effect\.(?:c|m)?js$/u;
const EFFECT_BFF_WORKER_SUPPORT_PATTERN =
  /^worker\/__modern_worker_(?:runtime|shared)_*\.(?:c|m)?js$/u;
const isEffectBffWorkerArtifact = (logicalPath: string) =>
  EFFECT_BFF_WORKER_PATTERN.test(logicalPath) ||
  EFFECT_BFF_WORKER_SUPPORT_PATTERN.test(logicalPath);
const effectBffWorkerArtifacts = (files: string[]) =>
  files.some(logicalPath => EFFECT_BFF_WORKER_PATTERN.test(logicalPath))
    ? files.filter(isEffectBffWorkerArtifact)
    : [];
const CRAWLER_POLICY_PATH = 'public/robots.txt';
const isPublicMetadataPath = (logicalPath: string) =>
  logicalPath === 'public/_headers' ||
  /^public\/\.well-known\/[^/]+\.json$/u.test(logicalPath);
const PUBLIC_BUILD_ARTIFACT_PATH = `public/${ULTRAMODERN_BUILD_ARTIFACT_FILE}`;
// Files an app declared through `deploy.<target>.publicAssets`. The deploy
// output stages them from app-root sources; they are served data, not a
// UI/client surface, so API-only units may carry them.
const DECLARED_PUBLIC_ASSET_RUNTIME = 'public-asset';

const resolveDeclaredPublicAssets = (
  files: readonly string[],
  declaredPublicAssets: readonly string[],
  target: 'Node' | 'Cloudflare',
) => {
  const staged = new Set(files);
  const declared = new Set<string>();
  for (const logicalPath of declaredPublicAssets) {
    if (!logicalPath.startsWith('public/') || !staged.has(logicalPath)) {
      throw new Error(
        `[ultramodern-release-envelope] final ${target} staging has no declared public asset file ${JSON.stringify(logicalPath)}.`,
      );
    }
    declared.add(logicalPath);
  }
  return declared;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const flattenStrings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(flattenStrings)
      : [];

const collectNestedStrings = (value: unknown, key: string): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(item => collectNestedStrings(item, key));
  }
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([entryKey, entryValue]) => [
    ...(entryKey === key ? flattenStrings(entryValue) : []),
    ...collectNestedStrings(entryValue, key),
  ]);
};

// Native MF consumers can import remotes without emitting their own remote entry.
// Only local routeAssets declarations may supply their browser evidence.
const emptyProducerRouteModules = async (
  distDirectory: string,
  files: string[],
  manifest: unknown,
  manifestLogicalPath: string,
): Promise<string[]> => {
  if (
    !isRecord(manifest) ||
    !Array.isArray(manifest['exposes']) ||
    manifest['exposes'].length !== 0 ||
    !Array.isArray(manifest['remotes']) ||
    manifest['remotes'].some(
      remote =>
        !isRecord(remote) ||
        ['federationContainerName', 'moduleName', 'alias', 'entry'].some(
          key =>
            typeof remote[key] !== 'string' || remote[key].trim().length === 0,
        ),
    ) ||
    !isRecord(manifest['metaData']) ||
    !isRecord(manifest['metaData']['remoteEntry']) ||
    manifest['metaData']['remoteEntry']['name'] !== '' ||
    manifest['metaData']['remoteEntry']['path'] !== '' ||
    manifest['metaData']['remoteEntry']['type'] !== 'global'
  ) {
    return [];
  }
  const publicPath = manifest['metaData']['publicPath'];
  // Reject encoded/ambiguous paths before URL parsing can normalize traversal.
  const safeReference = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\\\\%?#\s]/u.test(value) &&
    !value.split('/').some(segment => segment === '.' || segment === '..');
  if (!safeReference(publicPath)) {
    return [];
  }
  const absoluteBase = /^https?:\/\//u.test(publicPath);
  if (
    publicPath !== 'auto' &&
    (!publicPath.endsWith('/') ||
      (!absoluteBase &&
        (!publicPath.startsWith('/') || publicPath.startsWith('//'))))
  ) {
    return [];
  }
  if (absoluteBase) {
    const base = new URL(publicPath);
    if (
      base.username.length > 0 ||
      base.password.length > 0 ||
      base.href !== publicPath
    ) {
      return [];
    }
  }
  const directory = path.posix.dirname(manifestLogicalPath);
  const routesManifest = await readJson(
    path.join(distDirectory, directory, 'routes-manifest.json'),
  );
  if (!isRecord(routesManifest) || !isRecord(routesManifest['routeAssets'])) {
    return [];
  }
  const modules = new Set<string>();
  for (const route of Object.values(routesManifest['routeAssets'])) {
    if (!isRecord(route) || !Array.isArray(route['assets'])) {
      return [];
    }
    for (const reference of route['assets']) {
      if (!safeReference(reference) || reference.startsWith('//')) {
        return [];
      }
      let relative = reference;
      if (/^https?:\/\//u.test(reference)) {
        if (!absoluteBase || !reference.startsWith(publicPath)) {
          return [];
        }
        relative = reference.slice(publicPath.length);
      } else if (reference.startsWith('/')) {
        const prefix =
          publicPath === 'auto'
            ? '/'
            : absoluteBase
              ? new URL(publicPath).pathname
              : publicPath;
        if (!reference.startsWith(prefix)) {
          return [];
        }
        relative = reference.slice(prefix.length);
      }
      // Never allow API, SSR, backend containers, or unrelated on-disk modules.
      if (
        !/^(?:static|html|public)\/[^:]+$/u.test(relative) ||
        relative.includes('//')
      ) {
        return [];
      }
      const logicalPath = path.posix.join(directory, relative);
      if (!files.includes(logicalPath)) {
        return [];
      }
      // A browser-named symlink to server/private bytes is not browser evidence.
      const assetStat = await fs.lstat(path.join(distDirectory, logicalPath));
      if (!assetStat.isFile()) {
        return [];
      }
      if (COMPILED_MODULE_PATTERN.test(logicalPath)) {
        modules.add(logicalPath);
      }
    }
  }
  return [...modules];
};

const manifestReferencedClientModules = async (
  distDirectory: string,
  files: string[],
  manifestLogicalPath = 'mf-manifest.json',
) => {
  const manifest = await readJson(
    path.join(distDirectory, manifestLogicalPath),
  );
  const references = [
    ...collectNestedStrings(manifest, 'path'),
    ...collectNestedStrings(manifest, 'name'),
    ...collectNestedStrings(manifest, 'sync'),
    ...collectNestedStrings(manifest, 'async'),
  ];
  const normalizedReferences = new Set(
    references
      .filter((value): value is string => typeof value === 'string')
      .map(value => value.replace(/^https?:\/\/[^/]+/u, ''))
      .map(value => value.replace(/^\/+/u, '')),
  );
  const modules = files.filter(
    logicalPath =>
      COMPILED_MODULE_PATTERN.test(logicalPath) &&
      [...normalizedReferences].some(
        reference =>
          reference === logicalPath ||
          reference.endsWith(`/${logicalPath}`) ||
          logicalPath.endsWith(`/${reference}`),
      ),
  );
  return modules.length > 0
    ? modules
    : emptyProducerRouteModules(
        distDirectory,
        files,
        manifest,
        manifestLogicalPath,
      );
};

const routeReferencedSsrModules = async (
  distDirectory: string,
  files: string[],
  target: MicroVerticalReleaseTarget,
  routeSpecLogicalPath = 'route.json',
) => {
  const routeSpec = await readJson(
    path.join(distDirectory, routeSpecLogicalPath),
  );
  const field = target === 'node' ? 'bundle' : 'worker';
  const references = collectNestedStrings(routeSpec, field).map(value =>
    value.replace(/^\/+/u, ''),
  );
  return files.filter(
    logicalPath =>
      COMPILED_MODULE_PATTERN.test(logicalPath) &&
      references.includes(logicalPath),
  );
};

const readJson = async (filePath: string): Promise<unknown> =>
  JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown;

const isFilesystemPathInside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
};

const isMissingPathError = (error: unknown) =>
  isRecord(error) && error['code'] === 'ENOENT';

const resolveSafeReleaseEnvelopePath = async ({
  artifactRoot,
  createDirectory,
}: {
  artifactRoot: string;
  createDirectory: boolean;
}): Promise<string | undefined> => {
  const resolvedRoot = path.resolve(artifactRoot);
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

const collectFiles = async (root: string): Promise<string[]> => {
  const resolvedRoot = path.resolve(root);
  const realRoot = await fs.realpath(resolvedRoot);

  const collectDirectory = async (
    relativeDirectory: string,
  ): Promise<string[]> => {
    const directory = path.join(
      resolvedRoot,
      ...relativeDirectory.split('/').filter(Boolean),
    );
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const logicalPath = path.posix.join(relativeDirectory, entry.name);
      if (logicalPath === 'release' || logicalPath.startsWith('release/')) {
        continue;
      }
      if (entry.isDirectory()) {
        files.push(...(await collectDirectory(logicalPath)));
        continue;
      }
      if (entry.isFile()) {
        files.push(logicalPath);
        continue;
      }
      if (!entry.isSymbolicLink()) {
        continue;
      }

      const lexicalPath = path.join(resolvedRoot, ...logicalPath.split('/'));
      let realPath: string;
      try {
        realPath = await fs.realpath(lexicalPath);
      } catch {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} cannot be resolved.`,
        );
      }
      if (!isFilesystemPathInside(realRoot, realPath)) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} resolves outside artifactRoot.`,
        );
      }
      const targetStat = await fs.stat(realPath);
      if (!targetStat.isFile() && !targetStat.isDirectory()) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} must resolve to a file or directory.`,
        );
      }
      const targetLogicalPath = path
        .relative(realRoot, realPath)
        .split(path.sep)
        .join('/');
      if (
        targetLogicalPath === 'release' ||
        targetLogicalPath.startsWith('release/')
      ) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} targets private release metadata.`,
        );
      }
      if (
        targetStat.isDirectory() &&
        isFilesystemPathInside(
          realPath,
          await fs.realpath(path.dirname(lexicalPath)),
        )
      ) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} targets an ancestor directory.`,
        );
      }
      files.push(logicalPath);
    }
    return files;
  };

  return (await collectDirectory('')).sort();
};

const releaseArtifact = (
  logicalPath: string,
  runtime: string,
): MicroVerticalReleaseArtifactInput => ({
  logicalPath,
  runtime,
});

type ReleaseIdentityCarrierSurface =
  'apiBackend' | 'backendFederation' | 'ssr' | 'uiClient';

type ReleaseIdentityCarrierPaths = Partial<
  Record<ReleaseIdentityCarrierSurface, string[]>
>;

const writeReleaseIdentityCarrierMetadata = async (
  artifactRoot: string,
  identity: MicroVerticalReleaseIdentity,
  carrierPaths: ReleaseIdentityCarrierPaths,
) => {
  const surfacesByPath = new Map<string, Set<ReleaseIdentityCarrierSurface>>();
  for (const [surface, logicalPaths] of Object.entries(carrierPaths) as [
    ReleaseIdentityCarrierSurface,
    string[],
  ][]) {
    if (
      logicalPaths.length === 0 &&
      surface !== 'ssr' &&
      surface !== 'uiClient'
    ) {
      throw new Error(
        `[ultramodern-release-envelope] ${surface} has no declared release-identity carrier artifact.`,
      );
    }
    for (const logicalPath of logicalPaths) {
      const surfaces = surfacesByPath.get(logicalPath) ?? new Set();
      surfaces.add(surface);
      surfacesByPath.set(logicalPath, surfaces);
    }
  }

  const carriers = await Promise.all(
    [...surfacesByPath]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(async ([logicalPath, surfaces]) => {
        const bytes = await fs.readFile(path.join(artifactRoot, logicalPath));
        return {
          logicalPath,
          byteLength: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          surfaces: [...surfaces].sort((left, right) =>
            left.localeCompare(right),
          ),
        };
      }),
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
  await fs.writeFile(
    metadataPath,
    `${JSON.stringify(
      {
        schemaVersion: MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_SCHEMA_VERSION,
        kind: MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_KIND,
        identity,
        carriers,
      },
      null,
      2,
    )}\n`,
  );
  return releaseArtifact(
    MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
    'release-identity-metadata',
  );
};

const createReleaseArtifactInputs = async (
  distDirectory: string,
  identity: MicroVerticalReleaseIdentity,
  target: MicroVerticalReleaseTarget,
  apiOnly: boolean,
  uiOnly: boolean,
  shellConsumer: boolean,
) => {
  // A Shell consumes remotes and a UI-only unit has no backend; neither
  // publishes a backend federation pair.
  const backendProducer = !uiOnly && !shellConsumer;
  const files = await collectFiles(distDirectory);
  // Rspack emits these runtime/shared chunks for UI SSR too. Only an actual
  // Effect BFF entry makes the shared worker support part of that API surface.
  const effectWorkerPaths = effectBffWorkerArtifacts(files);
  if (target === 'node' && files.some(isEffectBffWorkerArtifact)) {
    throw new Error(
      '[ultramodern-release-envelope] Node target conflicts with a Cloudflare Effect API/BFF worker artifact; resolve the canonical deploy target instead of emitting a Node envelope for Cloudflare output.',
    );
  }
  const uiClientPaths = files.filter(logicalPath => {
    const topLevel = logicalPath.split('/')[0];
    return (
      topLevel === 'static' ||
      topLevel === 'html' ||
      (topLevel === 'public' &&
        logicalPath !== CRAWLER_POLICY_PATH &&
        logicalPath !== PUBLIC_BUILD_ARTIFACT_PATH &&
        !isPublicMetadataPath(logicalPath)) ||
      [
        'index.html',
        'mf-manifest.json',
        'mf-stats.json',
        'remoteEntry.js',
        'routes-manifest.json',
        'loadable-stats.json',
      ].includes(logicalPath)
    );
  });
  const ssrPaths =
    target === 'node'
      ? files.filter(
          logicalPath =>
            logicalPath.startsWith('bundles/') &&
            COMPILED_MODULE_PATTERN.test(logicalPath),
        )
      : files.filter(
          logicalPath =>
            logicalPath.startsWith('worker/') &&
            COMPILED_MODULE_PATTERN.test(logicalPath) &&
            !effectWorkerPaths.includes(logicalPath),
        );
  const nodeApiEntryPaths = files.filter(
    logicalPath =>
      logicalPath.startsWith('api/') &&
      COMPILED_MODULE_PATTERN.test(logicalPath),
  );
  const apiBackendPaths =
    target === 'node'
      ? files.filter(
          logicalPath =>
            (logicalPath.startsWith('api/') ||
              logicalPath.startsWith('shared/')) &&
            COMPILED_MODULE_PATTERN.test(logicalPath),
        )
      : effectWorkerPaths;

  if (
    backendProducer &&
    target === 'cloudflare' &&
    effectWorkerPaths.length === 0
  ) {
    throw new Error(
      '[ultramodern-release-envelope] cloudflare MicroVertical has no actual Effect API/BFF worker artifact.',
    );
  }

  if (apiOnly && (uiClientPaths.length > 0 || ssrPaths.length > 0)) {
    throw new Error(
      '[ultramodern-release-envelope] API-only MicroVertical emitted an undeclared UI/client or SSR surface.',
    );
  }
  if (!apiOnly && uiClientPaths.length === 0) {
    throw new Error(
      `[ultramodern-release-envelope] ${target} full-stack MicroVertical has no UI/client artifacts.`,
    );
  }
  if (!apiOnly && ssrPaths.length === 0) {
    throw new Error(
      `[ultramodern-release-envelope] ${target} full-stack MicroVertical has no ${target === 'node' ? 'Node' : 'workerd'} SSR artifacts.`,
    );
  }
  if (uiOnly && (apiBackendPaths.length > 0 || nodeApiEntryPaths.length > 0))
    throw new Error(
      '[ultramodern-release-envelope] UI-only application emitted an undeclared API/backend artifact.',
    );
  if (
    backendProducer &&
    ((target === 'node' && nodeApiEntryPaths.length === 0) ||
      apiBackendPaths.length === 0)
  ) {
    throw new Error(
      `[ultramodern-release-envelope] ${target} MicroVertical has no actual ${target === 'node' ? 'compiled Node Effect API artifact' : 'Effect API/BFF worker artifact'}.`,
    );
  }

  const clientExecutionPaths = apiOnly
    ? []
    : await manifestReferencedClientModules(distDirectory, files);
  if (!apiOnly && clientExecutionPaths.length === 0) {
    throw new Error(
      '[ultramodern-release-envelope] UI/client manifest references no compiled execution module.',
    );
  }
  const ssrExecutionPaths = apiOnly
    ? []
    : await routeReferencedSsrModules(distDirectory, files, target);
  if (!apiOnly && ssrExecutionPaths.length === 0) {
    throw new Error(
      `[ultramodern-release-envelope] route manifest references no emitted ${target === 'node' ? 'Node' : 'Cloudflare'} SSR execution module.`,
    );
  }

  const runtimeByPath = new Map<string, string>();
  const add = (paths: string[], runtime: string) => {
    for (const logicalPath of paths) {
      const existing = runtimeByPath.get(logicalPath);
      if (existing !== undefined && existing !== '' && existing !== runtime) {
        throw new Error(
          `[ultramodern-release-envelope] artifact "${logicalPath}" cannot carry conflicting runtimes "${existing}" and "${runtime}".`,
        );
      }
      runtimeByPath.set(logicalPath, runtime);
    }
  };
  add(uiClientPaths, 'browser');
  add(
    files.filter(logicalPath => logicalPath === CRAWLER_POLICY_PATH),
    'crawler-policy',
  );
  add(files.filter(isPublicMetadataPath), 'public-metadata');
  add(ssrPaths, target === 'node' ? 'nodejs' : 'workerd');
  add(apiBackendPaths, target === 'node' ? 'nodejs' : 'workerd-effect');
  add([ULTRAMODERN_BUILD_ARTIFACT_FILE], 'release-identity-metadata');
  add(
    files.filter(logicalPath => logicalPath === PUBLIC_BUILD_ARTIFACT_PATH),
    'release-identity-metadata',
  );
  if (backendProducer) {
    add([BACKEND_FEDERATION_MANIFEST_FILE], 'module-federation-manifest');
    add(
      [BACKEND_FEDERATION_REMOTE_ENTRY_FILE],
      target === 'node' ? 'nodejs' : 'commonjs-module',
    );
  }
  if (shellConsumer) {
    // The Shell is the deployed entry point: every remaining build file is
    // part of its deployment and must be bound.
    for (const logicalPath of files) {
      if (!runtimeByPath.has(logicalPath)) {
        runtimeByPath.set(logicalPath, `${target}-deployment`);
      }
    }
  }

  const surfaces: MicroVerticalReleaseSurfaces = {
    uiClient: [...uiClientPaths].sort((left, right) =>
      left.localeCompare(right),
    ),
    ssr: [...ssrPaths].sort((left, right) => left.localeCompare(right)),
    apiBackend: [...apiBackendPaths].sort((left, right) =>
      left.localeCompare(right),
    ),
    ...(backendProducer
      ? {
          backendFederation: {
            manifest: BACKEND_FEDERATION_MANIFEST_FILE,
            container: BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
          },
        }
      : {}),
  };
  const artifacts = [...runtimeByPath]
    .map(([logicalPath, runtime]) => releaseArtifact(logicalPath, runtime))
    .sort((left, right) => left.logicalPath.localeCompare(right.logicalPath));
  const identityCarrierMetadata = await writeReleaseIdentityCarrierMetadata(
    distDirectory,
    identity,
    {
      ...(apiBackendPaths.length > 0 ? { apiBackend: apiBackendPaths } : {}),
      ...(backendProducer
        ? {
            backendFederation: [
              BACKEND_FEDERATION_MANIFEST_FILE,
              BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
            ],
          }
        : {}),
      ssr: [...new Set([...ssrExecutionPaths, ...ssrPaths])],
      uiClient: uiClientPaths.filter(logicalPath =>
        COMPILED_MODULE_PATTERN.test(logicalPath),
      ),
    },
  );
  return {
    artifacts: [...artifacts, identityCarrierMetadata].sort((left, right) =>
      left.logicalPath.localeCompare(right.logicalPath),
    ),
    surfaces,
  };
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
  const finalized = (await pathExists(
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

const pathExists = async (filePath: string) => {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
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
}: {
  apiOnly: boolean;
  appDirectory?: string;
  distDirectory: string;
  requirePromotable?: boolean;
  expectedRendererProfile?: RendererProfile;
  role?: 'microvertical' | 'shell';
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
    pathExists(backendManifestPath),
    pathExists(backendContainerPath),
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
      await Promise.all(
        participationPaths.map(async filePath => {
          try {
            await fs.lstat(filePath);
            return true;
          } catch (error) {
            if (isMissingPathError(error)) return false;
            throw error;
          }
        }),
      )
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
  const { artifacts, surfaces } = await createReleaseArtifactInputs(
    distDirectory,
    identity,
    target,
    apiOnly,
    uiOnly,
    shellConsumer,
  );
  const envelope = await createMicroVerticalReleaseEnvelope({
    artifactRoot: distDirectory,
    target,
    identity,
    ...(ui !== undefined ? { ui } : {}),
    artifacts,
    ...releaseEnvelopeSurfaces(surfaces, shellConsumer),
  });
  await verifyBuildArtifactCarriers(distDirectory, envelope);
  await writeReleaseEnvelope(distDirectory, envelope);
  return envelope;
};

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

export const verifyBuildOutputReleaseEnvelope = async (
  distDirectory: string,
  expectedTarget?: MicroVerticalReleaseTarget,
) => {
  const [hasEnvelope, hasBuildArtifact] = await Promise.all([
    pathExists(path.join(distDirectory, MICROVERTICAL_RELEASE_ENVELOPE_PATH)),
    pathExists(path.join(distDirectory, ULTRAMODERN_BUILD_ARTIFACT_FILE)),
  ]);
  return readFrameworkMicroVerticalReleaseEnvelope({
    artifactRoot: distDirectory,
    ...(expectedTarget !== undefined ? { expectedTarget } : {}),
    required: hasEnvelope || hasBuildArtifact,
  });
};

export const verifyNodeReleaseEnvelopeStaging = async ({
  outputDirectory,
}: {
  distDirectory?: string;
  outputDirectory: string;
}) =>
  readFrameworkMicroVerticalReleaseEnvelope({
    artifactRoot: outputDirectory,
    expectedTarget: 'node',
    required: true,
  });

const createNodeStagedReleaseArtifactInputs = async (
  outputDirectory: string,
  identity: MicroVerticalReleaseIdentity,
  apiOnly: boolean,
  uiOnly: boolean,
  declaredPublicAssets: readonly string[],
  shellConsumer: boolean,
) => {
  const backendProducer = !uiOnly && !shellConsumer;
  const files = await collectFiles(outputDirectory);
  const declaredPublicAssetPaths = resolveDeclaredPublicAssets(
    files,
    declaredPublicAssets,
    'Node',
  );
  for (const requiredPath of [
    'index.js',
    'package.json',
    ...(backendProducer
      ? [BACKEND_FEDERATION_MANIFEST_FILE, BACKEND_FEDERATION_REMOTE_ENTRY_FILE]
      : []),
  ]) {
    if (!files.includes(requiredPath)) {
      throw new Error(
        `[ultramodern-release-envelope] final Node staging is missing ${requiredPath}.`,
      );
    }
  }

  const backendFederationPaths = new Set([
    BACKEND_FEDERATION_MANIFEST_FILE,
    BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  ]);
  if (
    shellConsumer &&
    files.some(logicalPath => backendFederationPaths.has(logicalPath))
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final Shell Node staging cannot contain a backend federation producer artifact.',
    );
  }
  const uiClientPaths = files.filter(logicalPath => {
    const topLevel = logicalPath.split('/')[0];
    return (
      topLevel === 'static' ||
      topLevel === 'html' ||
      (topLevel === 'public' &&
        logicalPath !== CRAWLER_POLICY_PATH &&
        logicalPath !== PUBLIC_BUILD_ARTIFACT_PATH &&
        !isPublicMetadataPath(logicalPath) &&
        !declaredPublicAssetPaths.has(logicalPath)) ||
      [
        'index.html',
        'mf-manifest.json',
        'mf-stats.json',
        'remoteEntry.js',
        'routes-manifest.json',
        'loadable-stats.json',
      ].includes(logicalPath)
    );
  });
  const ssrPaths = files.filter(
    logicalPath =>
      logicalPath === 'index.js' ||
      (logicalPath.startsWith('bundles/') &&
        COMPILED_MODULE_PATTERN.test(logicalPath)),
  );
  const apiBackendPaths = files.filter(
    logicalPath =>
      (logicalPath.startsWith('api/') || logicalPath.startsWith('shared/')) &&
      COMPILED_MODULE_PATTERN.test(logicalPath),
  );
  if (
    uiOnly &&
    (apiBackendPaths.length > 0 ||
      files.some(logicalPath => backendFederationPaths.has(logicalPath)))
  )
    throw new Error(
      '[ultramodern-release-envelope] final UI-only Node staging contains an undeclared API/backend or backend federation artifact.',
    );
  if (
    apiOnly &&
    (uiClientPaths.length > 0 || ssrPaths.some(path => path !== 'index.js'))
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final API-only Node staging contains an undeclared UI/client or SSR surface.',
    );
  }
  for (const [surface, paths] of [
    ['UI/client', uiClientPaths],
    ['Node SSR', apiOnly ? [] : ssrPaths],
    ['Node API/backend', apiBackendPaths],
  ] as const) {
    if (
      paths.length === 0 &&
      (surface === 'Node API/backend' ? backendProducer : !apiOnly)
    ) {
      throw new Error(
        `[ultramodern-release-envelope] final Node staging has no ${surface} artifacts.`,
      );
    }
  }
  const clientExecutionPaths = apiOnly
    ? []
    : await manifestReferencedClientModules(outputDirectory, files);
  const ssrExecutionPaths = apiOnly
    ? []
    : await routeReferencedSsrModules(outputDirectory, files, 'node');
  if (
    !apiOnly &&
    (clientExecutionPaths.length === 0 || ssrExecutionPaths.length === 0)
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final Node manifests must reference emitted UI/client and SSR execution modules.',
    );
  }

  const runtimeByPath = new Map(
    files
      .filter(logicalPath => !backendFederationPaths.has(logicalPath))
      .map(logicalPath => [logicalPath, 'nodejs-deployment']),
  );
  for (const logicalPath of uiClientPaths) {
    runtimeByPath.set(logicalPath, 'browser');
  }
  for (const logicalPath of declaredPublicAssetPaths) {
    runtimeByPath.set(logicalPath, DECLARED_PUBLIC_ASSET_RUNTIME);
  }
  if (files.includes(CRAWLER_POLICY_PATH)) {
    runtimeByPath.set(CRAWLER_POLICY_PATH, 'crawler-policy');
  }
  for (const logicalPath of files.filter(isPublicMetadataPath)) {
    runtimeByPath.set(logicalPath, 'public-metadata');
  }
  for (const logicalPath of apiOnly ? [] : ssrPaths) {
    runtimeByPath.set(logicalPath, 'nodejs');
  }
  for (const logicalPath of apiBackendPaths) {
    runtimeByPath.set(logicalPath, 'nodejs');
  }
  if (backendProducer) {
    runtimeByPath.set(
      BACKEND_FEDERATION_MANIFEST_FILE,
      'module-federation-manifest',
    );
    runtimeByPath.set(BACKEND_FEDERATION_REMOTE_ENTRY_FILE, 'nodejs');
  }
  for (const logicalPath of [
    ULTRAMODERN_BUILD_ARTIFACT_FILE,
    PUBLIC_BUILD_ARTIFACT_PATH,
  ]) {
    if (files.includes(logicalPath))
      runtimeByPath.set(logicalPath, 'release-identity-metadata');
  }

  const identityCarrierMetadata = await writeReleaseIdentityCarrierMetadata(
    outputDirectory,
    identity,
    {
      ...(apiBackendPaths.length > 0 ? { apiBackend: apiBackendPaths } : {}),
      ...(backendProducer
        ? {
            backendFederation: [
              BACKEND_FEDERATION_MANIFEST_FILE,
              BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
            ],
          }
        : {}),
      ssr: apiOnly
        ? []
        : [
            ...new Set([
              ...ssrExecutionPaths,
              ...ssrPaths.filter(logicalPath => logicalPath !== 'index.js'),
            ]),
          ],
      uiClient: uiClientPaths.filter(logicalPath =>
        COMPILED_MODULE_PATTERN.test(logicalPath),
      ),
    },
  );
  return {
    artifacts: [
      ...[...runtimeByPath].map(([logicalPath, runtime]) =>
        releaseArtifact(logicalPath, runtime),
      ),
      identityCarrierMetadata,
    ].sort((left, right) => left.logicalPath.localeCompare(right.logicalPath)),
    surfaces: {
      uiClient: [...uiClientPaths].sort((left, right) =>
        left.localeCompare(right),
      ),
      ssr: apiOnly
        ? []
        : [...ssrPaths].sort((left, right) => left.localeCompare(right)),
      apiBackend: [...apiBackendPaths].sort((left, right) =>
        left.localeCompare(right),
      ),
      ...(backendProducer
        ? {
            backendFederation: {
              manifest: BACKEND_FEDERATION_MANIFEST_FILE,
              container: BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
            },
          }
        : {}),
    },
  };
};

export const emitNodeStagedReleaseEnvelope = async ({
  declaredPublicAssets = [],
  distDirectory,
  outputDirectory,
}: {
  /** Staged `deploy.node.publicAssets` files, relative to `outputDirectory`. */
  declaredPublicAssets?: readonly string[];
  distDirectory: string;
  outputDirectory: string;
}) => {
  const source = await verifyBuildOutputReleaseEnvelope(distDirectory, 'node');
  if (source === undefined) {
    return undefined;
  }
  const shellConsumer = source.kind === SHELL_RELEASE_ENVELOPE_KIND;
  const { artifacts, surfaces } = await createNodeStagedReleaseArtifactInputs(
    outputDirectory,
    source.identity,
    source.surfaces.uiClient.length === 0,
    source.surfaces.apiBackend.length === 0,
    declaredPublicAssets,
    shellConsumer,
  );
  const staged = await createMicroVerticalReleaseEnvelope({
    artifactRoot: outputDirectory,
    target: 'node',
    identity: source.identity,
    ...(source.ui !== undefined ? { ui: source.ui } : {}),
    artifacts,
    ...releaseEnvelopeSurfaces(surfaces, shellConsumer),
  });
  await verifyBuildArtifactCarriers(outputDirectory, staged);
  await writeReleaseEnvelope(outputDirectory, staged);
  return staged;
};

export const stageCloudflareReleaseEnvelope = async ({
  distDirectory,
  outputDirectory,
}: {
  distDirectory: string;
  outputDirectory: string;
}) => {
  const source = await verifyBuildOutputReleaseEnvelope(
    distDirectory,
    'cloudflare',
  );
  if (source === undefined) {
    return undefined;
  }
  const stagedEnvelopePath = path.join(
    outputDirectory,
    MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  );
  if (await pathExists(stagedEnvelopePath)) {
    throw new Error(
      '[ultramodern-release-envelope] Cloudflare staging contains a stale envelope before final output generation.',
    );
  }
  return source;
};

const createCloudflareStagedReleaseArtifactInputs = async (
  outputDirectory: string,
  identity: MicroVerticalReleaseIdentity,
  apiOnly: boolean,
  uiOnly: boolean,
  declaredPublicAssets: readonly string[],
  shellConsumer: boolean,
) => {
  const backendProducer = !uiOnly && !shellConsumer;
  const files = await collectFiles(outputDirectory);
  const declaredPublicAssetPaths = resolveDeclaredPublicAssets(
    files,
    declaredPublicAssets,
    'Cloudflare',
  );
  for (const requiredPath of [
    'server/index.mjs',
    'server/modern-worker-manifest.json',
    'wrangler.json',
    'package.json',
    ...(apiOnly ? [] : ['worker/package.json']),
  ]) {
    if (!files.includes(requiredPath)) {
      throw new Error(
        `[ultramodern-release-envelope] final Cloudflare staging is missing ${requiredPath}.`,
      );
    }
  }
  if (
    files.some(
      logicalPath =>
        logicalPath === 'public/release' ||
        logicalPath.startsWith('public/release/'),
    )
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final Cloudflare envelope must remain private and cannot be staged under public/release.',
    );
  }
  const backendManifestPath = `public/${BACKEND_FEDERATION_MANIFEST_FILE}`;
  const backendContainerPath = `public/${BACKEND_FEDERATION_REMOTE_ENTRY_FILE}`;
  const apiBackendPaths = effectBffWorkerArtifacts(files);
  if (
    backendProducer &&
    !files.some(logicalPath => EFFECT_BFF_WORKER_PATTERN.test(logicalPath))
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final Cloudflare staging has no actual Effect API/BFF worker artifact.',
    );
  }
  const ssrPaths = files.filter(
    logicalPath =>
      (logicalPath.startsWith('server/') ||
        logicalPath.startsWith('worker/')) &&
      COMPILED_MODULE_PATTERN.test(logicalPath) &&
      !apiBackendPaths.includes(logicalPath),
  );
  const uiClientPaths = files.filter(
    logicalPath =>
      logicalPath.startsWith('public/') &&
      logicalPath !== CRAWLER_POLICY_PATH &&
      !isPublicMetadataPath(logicalPath) &&
      !declaredPublicAssetPaths.has(logicalPath) &&
      logicalPath !== PUBLIC_BUILD_ARTIFACT_PATH &&
      logicalPath !== backendManifestPath &&
      logicalPath !== backendContainerPath,
  );
  if (
    shellConsumer &&
    files.some(
      logicalPath =>
        logicalPath === backendManifestPath ||
        logicalPath === backendContainerPath,
    )
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final Shell Cloudflare staging cannot contain a backend federation producer artifact.',
    );
  }
  if (
    uiOnly &&
    (apiBackendPaths.length > 0 ||
      files.some(
        logicalPath =>
          logicalPath === backendManifestPath ||
          logicalPath === backendContainerPath ||
          (logicalPath.startsWith('api/') &&
            COMPILED_MODULE_PATTERN.test(logicalPath)),
      ))
  )
    throw new Error(
      '[ultramodern-release-envelope] final UI-only Cloudflare staging contains an undeclared API/backend or backend federation artifact.',
    );
  if (
    apiOnly &&
    (uiClientPaths.length > 0 ||
      ssrPaths.some(path => path !== 'server/index.mjs'))
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final API-only Cloudflare staging contains an undeclared UI/client or SSR surface.',
    );
  }
  for (const [surface, paths] of [
    ['UI/client', uiClientPaths],
    ['Cloudflare SSR', apiOnly ? [] : ssrPaths],
    ['Cloudflare API/backend', apiBackendPaths],
  ] as const) {
    if (
      paths.length === 0 &&
      (surface === 'Cloudflare API/backend' ? backendProducer : !apiOnly)
    ) {
      throw new Error(
        `[ultramodern-release-envelope] final Cloudflare staging has no ${surface} artifacts.`,
      );
    }
  }
  for (const logicalPath of backendProducer
    ? [backendManifestPath, backendContainerPath]
    : []) {
    if (!files.includes(logicalPath)) {
      throw new Error(
        `[ultramodern-release-envelope] final Cloudflare staging is missing ${logicalPath}.`,
      );
    }
  }

  const clientExecutionPaths = apiOnly
    ? []
    : await manifestReferencedClientModules(
        outputDirectory,
        files,
        'public/mf-manifest.json',
      );
  const ssrExecutionPaths = apiOnly
    ? []
    : await routeReferencedSsrModules(
        outputDirectory,
        files,
        'cloudflare',
        'server/route.json',
      );
  if (
    !apiOnly &&
    (clientExecutionPaths.length === 0 || ssrExecutionPaths.length === 0)
  ) {
    throw new Error(
      '[ultramodern-release-envelope] final Cloudflare manifests must reference emitted UI/client and SSR execution modules.',
    );
  }

  const runtimeByPath = new Map<string, string>();
  for (const logicalPath of files) {
    runtimeByPath.set(logicalPath, 'cloudflare-deployment');
  }
  const add = (paths: string[], runtime: string) => {
    for (const logicalPath of paths) {
      runtimeByPath.set(logicalPath, runtime);
    }
  };
  add(uiClientPaths, 'browser');
  add([...declaredPublicAssetPaths], DECLARED_PUBLIC_ASSET_RUNTIME);
  if (files.includes(CRAWLER_POLICY_PATH)) {
    runtimeByPath.set(CRAWLER_POLICY_PATH, 'crawler-policy');
  }
  add(files.filter(isPublicMetadataPath), 'public-metadata');
  add(apiOnly ? [] : ssrPaths, 'workerd');
  add(apiBackendPaths, 'workerd-effect');
  if (backendProducer) {
    add([backendManifestPath], 'module-federation-manifest');
    add([backendContainerPath], 'commonjs-module');
  }
  add(
    files.filter(
      logicalPath =>
        logicalPath === ULTRAMODERN_BUILD_ARTIFACT_FILE ||
        logicalPath === PUBLIC_BUILD_ARTIFACT_PATH,
    ),
    'release-identity-metadata',
  );

  const identityCarrierMetadata = await writeReleaseIdentityCarrierMetadata(
    outputDirectory,
    identity,
    {
      ...(apiBackendPaths.length > 0 ? { apiBackend: apiBackendPaths } : {}),
      ...(backendProducer
        ? { backendFederation: [backendManifestPath, backendContainerPath] }
        : {}),
      ssr: apiOnly
        ? []
        : [
            ...new Set([
              ...ssrExecutionPaths,
              ...ssrPaths.filter(logicalPath =>
                logicalPath.startsWith('worker/'),
              ),
            ]),
          ],
      uiClient: uiClientPaths.filter(logicalPath =>
        COMPILED_MODULE_PATTERN.test(logicalPath),
      ),
    },
  );
  return {
    artifacts: [
      ...[...runtimeByPath].map(([logicalPath, runtime]) =>
        releaseArtifact(logicalPath, runtime),
      ),
      identityCarrierMetadata,
    ].sort((left, right) => left.logicalPath.localeCompare(right.logicalPath)),
    surfaces: {
      uiClient: [...uiClientPaths].sort((left, right) =>
        left.localeCompare(right),
      ),
      ssr: apiOnly
        ? []
        : [...ssrPaths].sort((left, right) => left.localeCompare(right)),
      apiBackend: [...apiBackendPaths].sort((left, right) =>
        left.localeCompare(right),
      ),
      ...(backendProducer
        ? {
            backendFederation: {
              manifest: backendManifestPath,
              container: backendContainerPath,
            },
          }
        : {}),
    },
  };
};

export const emitCloudflareStagedReleaseEnvelope = async ({
  declaredPublicAssets = [],
  distDirectory,
  outputDirectory,
}: {
  /** Staged `deploy.worker.publicAssets` files, relative to `outputDirectory`. */
  declaredPublicAssets?: readonly string[];
  distDirectory: string;
  outputDirectory: string;
}) => {
  const source = await verifyBuildOutputReleaseEnvelope(
    distDirectory,
    'cloudflare',
  );
  if (source === undefined) {
    return undefined;
  }
  const shellConsumer = source.kind === SHELL_RELEASE_ENVELOPE_KIND;
  const { artifacts, surfaces } =
    await createCloudflareStagedReleaseArtifactInputs(
      outputDirectory,
      source.identity,
      source.surfaces.uiClient.length === 0,
      source.surfaces.apiBackend.length === 0,
      declaredPublicAssets,
      shellConsumer,
    );
  const staged = await createMicroVerticalReleaseEnvelope({
    artifactRoot: outputDirectory,
    target: 'cloudflare',
    identity: source.identity,
    ...(source.ui !== undefined ? { ui: source.ui } : {}),
    artifacts,
    ...releaseEnvelopeSurfaces(surfaces, shellConsumer),
  });
  await verifyBuildArtifactCarriers(outputDirectory, staged);
  await writeReleaseEnvelope(outputDirectory, staged);
  return staged;
};

export const verifyCloudflareReleaseEnvelopeStaging = async (
  outputDirectory: string,
) =>
  readFrameworkMicroVerticalReleaseEnvelope({
    artifactRoot: outputDirectory,
    expectedTarget: 'cloudflare',
    required: true,
  });
