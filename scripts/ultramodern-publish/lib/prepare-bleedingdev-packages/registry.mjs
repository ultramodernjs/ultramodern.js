// Consumer: publish-bleedingdev.yml preflight, publish, and exact registry verification.
import fs from 'node:fs';
import path from 'node:path';
import validationKit from '../../../lib/validation-kit.js';
import { run, sleep } from './commands.mjs';
import {
  npmPublishAttempts,
  npmPublishRetryDelayMs,
  ultramodernCreateSourceName,
} from './constants.mjs';
import {
  preflightTrustedPublishingPackages,
  publishAcceptedPackage,
  validateAcceptedPackageDryRun,
} from './npm-buffer-publisher.mjs';
import {
  createRegistryProvenanceExpectation,
  historicalRegistryProvenanceExpectations,
  slsaProvenanceV1,
  verifyRegistryProvenance,
} from './provenance.mjs';
import {
  createRegistryPropagationDeadline,
  pollRegistryPropagation,
} from './registry-propagation.mjs';
import {
  assertRegistryDistMatches,
  fetchRegistryPackageMetadata,
  isRegistryMetadataNotFoundError,
  isRegistryNotFoundError,
  isThrottledRegistryMetadataError,
  isTransientNpmPublishError,
  lookupRegistryDistTag,
  lookupRegistryPackageDist,
  lookupRegistryPackument,
  mapWithConcurrency,
  pinnedRegistryTarballUrl,
  readRegistryInstallView,
  registryPackumentDist,
  registryPackumentDistTag,
  verifyRegistryTarball,
} from './registry-read.mjs';
import {
  assertVerifiedReleaseArtifacts,
  readVerifiedPackageArtifactBytes,
  verifyPackageArtifact,
  verifyPackageArtifactBytes,
} from './release-artifacts.mjs';

/** @type {(value: unknown, label: string) => asserts value is string} */
const assertNonEmptyString = validationKit.assertNonEmptyString;
/** @type {(value: unknown, label: string) => asserts value is Record<string, unknown>} */
const assertPlainObject = validationKit.assertPlainObject;

// This code-reviewed checkpoint is deliberately independent of mutable npm
// packuments; only the listed legacy identities may bypass provenance.
/**
 * @typedef {{version: string, publishedAt: string, integrity: string}} PinnedVersion
 * @typedef {{cutoverAnchor?: PinnedVersion & {sourceCommit: string}, grandfatheredVersions?: readonly PinnedVersion[], provenanceRequiredFromFirstVersion?: boolean}} ChronologyPolicy
 * @typedef {{dist?: {integrity?: unknown, attestations?: {provenance?: {predicateType?: unknown}}}, name?: unknown, version?: unknown}} PublishedVersion
 * @typedef {{name: unknown, versions: Record<string, PublishedVersion>, time: Record<string, string>}} RegistryMetadata
 * @typedef {ReturnType<typeof registryVersionChronology>[number]} ChronologyEntry
 * @typedef {ReturnType<typeof createRegistryProvenanceExpectation>} ProvenanceExpectation
 * @typedef {{fetchImpl?: typeof fetch, verifyRegistryProvenance?: typeof verifyRegistryProvenance, bundleVerifier?: Parameters<typeof verifyRegistryProvenance>[4], wait?: typeof sleep}} ChronologyDependencies
 * @type {Readonly<Record<string, ChronologyPolicy>>}
 */
const registrySourceChronologyPolicies = Object.freeze({
  '@bleedingdev/modern-js-create': Object.freeze({
    cutoverAnchor: Object.freeze({
      integrity:
        'sha512-fK3mRQR/eyTRdgvuRb+Scg8lWS2ijqhAPy/d97SoRJ+12yFZHD/e4JWTQZcm9zxkOJn0kp4BJypVjwtlI63L6Q==',
      publishedAt: '2026-05-16T21:22:57.171Z',
      sourceCommit: '846d489312f17f48c5bfbf88d1d16164ffd6f465',
      version: '3.2.0-ultramodern.1',
    }),
    grandfatheredVersions: Object.freeze([
      Object.freeze({
        integrity:
          'sha512-+ZyvnxrZouvlF5yqdw6rbtEB/+X8GJJLrBNzKVZhN7aSjYbBI1nVgugRE0IogCNtyQzibOfakbeWNKwKtEI62Q==',
        publishedAt: '2026-05-16T14:50:19.166Z',
        version: '3.2.0-ultramodern.0',
      }),
    ]),
  }),
  '@bleedingdev/modern-js-ultramodern-create': Object.freeze({
    provenanceRequiredFromFirstVersion: true,
  }),
});

const maxRegistryConcurrency = 8;
const chronologyVerificationConcurrency = 8;

/**
 * @param {{publishConcurrency?: number}} options
 */
function resolveRegistryConcurrency(options) {
  const requested = Number(options?.publishConcurrency);
  if (!Number.isInteger(requested) || requested < 1) {
    return 1;
  }
  return Math.min(requested, maxRegistryConcurrency);
}

/**
 * @param {string} packageName
 * @param {string} packDir
 */
function packSourcePackage(packageName, packDir) {
  const before = new Set(fs.readdirSync(packDir));
  run(
    'pnpm',
    ['--filter', packageName, 'pack', '--pack-destination', packDir],
    {
      stdio: 'pipe',
    },
  );
  const after = fs.readdirSync(packDir);
  const created = after.filter(
    name => !before.has(name) && name.endsWith('.tgz'),
  );
  if (created.length !== 1 || created[0] === undefined) {
    throw new Error(
      `Expected one pack artifact for ${packageName}, got ${created.length}`,
    );
  }
  return path.join(packDir, created[0]);
}

/**
 * @param {string} tarball
 * @param {string} targetDir
 */
function extractTarball(tarball, targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  run('tar', ['-xzf', tarball, '-C', targetDir], { stdio: 'pipe' });
  return path.join(targetDir, 'package');
}

/**
 * @param {string} packageName
 * @param {string} version
 */
async function packageExists(packageName, version) {
  return (await lookupRegistryPackageDist(packageName, version)) !== null;
}

/**
 * @param {string | undefined} value
 * @param {string} label
 */
function parseRegistryTimestamp(value, label) {
  assertNonEmptyString(value, label);
  const timestamp = Date.parse(value);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString() !== value
  ) {
    throw new Error(`${label} must be a canonical ISO-8601 timestamp`);
  }
  return timestamp;
}

/**
 * @param {string} packageName
 */
function registrySourceChronologyPolicy(packageName) {
  const policy = registrySourceChronologyPolicies[packageName];
  if (policy === undefined) {
    throw new Error(
      `${packageName} has no independently maintained registry provenance chronology policy`,
    );
  }
  return policy;
}

/**
 * @param {ChronologyEntry} entry
 * @param {PinnedVersion} expected
 * @param {string} packageName
 * @param {string} label
 */
function assertPinnedRegistryChronologyEntry(
  entry,
  expected,
  packageName,
  label,
) {
  if (entry.version !== expected.version) {
    throw new Error(
      `${packageName} registry ${label} expected version ${expected.version}, found ${entry.version}`,
    );
  }
  if (entry.publishedAt !== expected.publishedAt) {
    throw new Error(
      `${packageName}@${entry.version} registry ${label} publication time must be ${expected.publishedAt}`,
    );
  }
  assertPlainObject(
    entry.published.dist,
    `${packageName}@${entry.version} registry dist metadata`,
  );
  if (entry.published.dist.integrity !== expected.integrity) {
    throw new Error(
      `${packageName}@${entry.version} registry ${label} integrity does not match the independently maintained chronology`,
    );
  }
}

/**
 * @param {RegistryMetadata} metadata
 * @param {string} packageName
 */
function registryVersionChronology(metadata, packageName) {
  assertPlainObject(metadata, `${packageName} registry metadata`);
  if (metadata.name !== packageName) {
    throw new Error(
      `${packageName} registry metadata identifies package ${String(metadata.name)}`,
    );
  }
  assertPlainObject(metadata.versions, `${packageName} registry versions`);
  assertPlainObject(metadata.time, `${packageName} registry time metadata`);
  const versionNames = Object.keys(metadata.versions).sort();
  const timeVersionNames = Object.keys(metadata.time)
    .filter(name => name !== 'created' && name !== 'modified')
    .sort();
  const versionNameSet = new Set(versionNames);
  const timeVersionNameSet = new Set(timeVersionNames);
  const versionsMissingTime = versionNames.filter(
    version => !timeVersionNameSet.has(version),
  );
  const timesMissingVersion = timeVersionNames.filter(
    version => !versionNameSet.has(version),
  );
  if (versionsMissingTime.length > 0 || timesMissingVersion.length > 0) {
    throw new Error(
      `${packageName} registry versions/time metadata disagree: versions missing from time [${versionsMissingTime.join(
        ', ',
      )}]; time versions missing from versions [${timesMissingVersion.join(', ')}]`,
    );
  }
  const created = parseRegistryTimestamp(
    metadata.time['created'],
    `${packageName} registry creation time`,
  );
  const modified = parseRegistryTimestamp(
    metadata.time['modified'],
    `${packageName} registry modification time`,
  );
  if (created > modified) {
    throw new Error(`${packageName} registry time metadata is out of order`);
  }

  const entries = Object.entries(metadata.versions).map(
    ([version, published], originalIndex) => {
      assertNonEmptyString(version, `${packageName} registry version`);
      assertPlainObject(
        published,
        `${packageName}@${version} registry version metadata`,
      );
      if (published.name !== packageName || published.version !== version) {
        throw new Error(
          `${packageName}@${version} registry version identity is inconsistent`,
        );
      }
      const publishedAt = metadata.time[version];
      const timestamp = parseRegistryTimestamp(
        publishedAt,
        `${packageName}@${version} registry publication time`,
      );
      if (timestamp < created || timestamp > modified) {
        throw new Error(
          `${packageName}@${version} registry publication time is outside the package lifetime`,
        );
      }
      return { originalIndex, published, publishedAt, timestamp, version };
    },
  );
  if (entries.length === 0) {
    throw new Error(`${packageName} registry metadata has no version ledger`);
  }
  entries.sort(
    (left, right) =>
      left.timestamp - right.timestamp ||
      left.originalIndex - right.originalIndex,
  );
  let previousTimestamp;
  for (const entry of entries) {
    if (previousTimestamp === entry.timestamp) {
      throw new Error(
        `${packageName} registry version chronology is ambiguous at ${entry.publishedAt}`,
      );
    }
    previousTimestamp = entry.timestamp;
  }
  return entries;
}

/**
 * @param {PublishedVersion} published
 */
function declaresSlsaV1Provenance(published) {
  return (
    published?.dist?.attestations?.provenance?.predicateType ===
    slsaProvenanceV1
  );
}

const registryProvenanceStatusPattern =
  /registry provenance returned HTTP (\d{3})$/u;

// A throttled attestation response carries no information about whether the
// version is provenanced, so it must never be reported as missing provenance.
/**
 * @param {unknown} error
 */
function isThrottledRegistryProvenanceError(error) {
  const match = registryProvenanceStatusPattern.exec(
    error instanceof Error ? error.message : '',
  );
  return match?.[1] === '429';
}

const registryProvenanceRetryAttempts = 4;
const registryProvenanceRetryDelayMs = 1000;

// Bounded backoff for throttled attestation reads; anything still throttled
// after the last attempt propagates so the chronology gate stays fail-closed.
/** @template T
 * @param {() => Promise<T>} operation
 */
async function retryThrottledProvenance(operation, wait = sleep) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= registryProvenanceRetryAttempts ||
        !isThrottledRegistryProvenanceError(error)
      ) {
        throw error;
      }
      await wait(registryProvenanceRetryDelayMs * attempt);
    }
  }
}

/**
 * @param {Parameters<typeof verifyRegistryProvenance>[2]} expectation
 */
function historicalProvenanceExpectation(expectation) {
  assertPlainObject(
    expectation.source,
    'Registry provenance source expectation',
  );
  return {
    certificateIdentity: expectation.certificateIdentity,
    issuer: expectation.issuer,
    source: { repository: expectation.source.repository },
    workflow: { ...expectation.workflow },
  };
}

/**
 * Authenticates a package's whole registry chronology against a code-reviewed
 * policy: the pinned grandfathered prefix (exact version, publication time and
 * integrity), the optional provenance cutover anchor, then SLSA v1 provenance
 * from the trusted repository and workflow for every later version. Shared by
 * the cohort source-commit gate and sidecar reuse; returns the per-version
 * evidence so each caller applies its own identity rule.
 * @param {{expectation: ProvenanceExpectation, metadata: RegistryMetadata, packageName: string, policy: ChronologyPolicy}} request
 * @param {ChronologyDependencies} [dependencies]
 */
async function verifyRegistryProvenanceChronology(
  { expectation, metadata, packageName, policy },
  dependencies = {},
) {
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch;
  const provenanceVerifier =
    dependencies.verifyRegistryProvenance ?? verifyRegistryProvenance;
  const provenanceRequiredFromFirstVersion =
    policy.provenanceRequiredFromFirstVersion === true;
  const { cutoverAnchor, grandfatheredVersions = [] } = policy;
  if (
    provenanceRequiredFromFirstVersion &&
    (cutoverAnchor != null || grandfatheredVersions.length > 0)
  ) {
    throw new Error(
      `${packageName} provenance policy cannot both require provenance from the first version and grandfather earlier versions`,
    );
  }
  const chronology = registryVersionChronology(metadata, packageName);
  const cutoverIndex = grandfatheredVersions.length;
  if (cutoverAnchor != null) {
    const anchorIndex = chronology.findIndex(
      entry => entry.version === cutoverAnchor.version,
    );
    if (anchorIndex === -1) {
      throw new Error(
        `${packageName} registry chronology is missing independently maintained provenance cutover anchor ${cutoverAnchor.version}`,
      );
    }
    if (anchorIndex !== cutoverIndex) {
      throw new Error(
        `${packageName} registry chronology before ${cutoverAnchor.version} is not independently authorized`,
      );
    }
  }
  const missingVersion = grandfatheredVersions[chronology.length];
  if (missingVersion !== undefined) {
    throw new Error(
      `${packageName} registry chronology is missing grandfathered version ${missingVersion.version}`,
    );
  }
  for (const [index, entry] of chronology.entries()) {
    const grandfatheredVersion = grandfatheredVersions[index];
    if (grandfatheredVersion === undefined) break;
    assertPinnedRegistryChronologyEntry(
      entry,
      grandfatheredVersion,
      packageName,
      'grandfathered version',
    );
  }
  const firstVerified = chronology[cutoverIndex];
  if (cutoverAnchor != null && firstVerified !== undefined) {
    assertPinnedRegistryChronologyEntry(
      firstVerified,
      cutoverAnchor,
      packageName,
      'provenance cutover anchor',
    );
    if (!declaresSlsaV1Provenance(firstVerified.published)) {
      throw new Error(
        `${packageName}@${cutoverAnchor.version} authenticated provenance cutover anchor is missing its SLSA v1 declaration`,
      );
    }
  }
  /** @param {ChronologyEntry} entry */
  const missingProvenance = entry =>
    cutoverAnchor != null
      ? `${packageName}@${entry.version} is missing SLSA v1 provenance after the ${cutoverAnchor.version} cutover`
      : provenanceRequiredFromFirstVersion
        ? `${packageName}@${entry.version} is missing SLSA v1 provenance; this identity requires provenance from its first published version`
        : `${packageName}@${entry.version} is missing SLSA v1 provenance and is not a grandfathered version`;
  if (
    firstVerified !== undefined &&
    !declaresSlsaV1Provenance(firstVerified.published)
  ) {
    throw new Error(missingProvenance(firstVerified));
  }

  const discoveryExpectations =
    historicalRegistryProvenanceExpectations(expectation);
  const outcomes = await mapWithConcurrency(
    chronology.slice(cutoverIndex),
    chronologyVerificationConcurrency,
    /** @param {ChronologyEntry} entry */
    async entry => {
      try {
        if (!declaresSlsaV1Provenance(entry.published)) {
          throw new Error(missingProvenance(entry));
        }
        const { dist } = entry.published;
        assertPlainObject(
          dist,
          `${packageName}@${entry.version} registry dist metadata`,
        );
        let evidence;
        const identityErrors = [];
        for (const historicalExpectation of discoveryExpectations) {
          const versionExpectation =
            cutoverAnchor != null && entry.version === cutoverAnchor.version
              ? {
                  ...historicalExpectation,
                  source: {
                    ...historicalExpectation.source,
                    commit: cutoverAnchor.sourceCommit,
                  },
                }
              : historicalExpectation;
          try {
            evidence = await retryThrottledProvenance(
              () =>
                provenanceVerifier(
                  {
                    integrity: dist.integrity,
                    targetName: packageName,
                    version: entry.version,
                  },
                  dist,
                  versionExpectation,
                  fetchImpl,
                  dependencies.bundleVerifier,
                ),
              dependencies.wait,
            );
            break;
          } catch (error) {
            // Throttling is not an identity mismatch; preserve its bounded
            // retry budget and fail closed without trying another identity.
            if (isThrottledRegistryProvenanceError(error)) throw error;
            identityErrors.push(error);
          }
        }
        if (identityErrors.length === discoveryExpectations.length)
          throw identityErrors[0];
        return { entry, evidence };
      } catch (error) {
        if (isThrottledRegistryProvenanceError(error)) {
          return {
            entry,
            error: new Error(
              `${packageName}@${entry.version} registry provenance is throttled; the published-cohort chronology cannot be authenticated`,
              { cause: error },
            ),
          };
        }
        return { entry, error };
      }
    },
  );
  // Assertions replay in chronology order so the reported failure is the
  // earliest one, exactly as a serial walk would report it.
  const results = outcomes.map(outcome => {
    if ('error' in outcome) throw outcome.error;
    const { entry, evidence } = outcome;
    if (evidence === undefined) {
      throw new Error(
        `${packageName}@${entry.version} has no verified provenance`,
      );
    }
    if (
      cutoverAnchor != null &&
      entry.version === cutoverAnchor.version &&
      evidence.sourceCommit !== cutoverAnchor.sourceCommit
    ) {
      throw new Error(
        `${packageName}@${cutoverAnchor.version} provenance cutover anchor authenticated unexpected source commit ${String(evidence.sourceCommit)}`,
      );
    }
    return { entry, evidence };
  });
  return { chronology, cutoverIndex, results };
}

/**
 * @param {{env?: NodeJS.ProcessEnv, packageName: string, requestedVersion: string, sourceCommit: string, sourceRepository: string}} request
 * @param {ChronologyDependencies} [dependencies]
 */
async function assertRegistrySourceCommitUnpublished(
  request,
  dependencies = {},
) {
  assertPlainObject(request, 'Registry source-cohort request');
  const {
    env = process.env,
    packageName,
    requestedVersion,
    sourceCommit,
    sourceRepository,
  } = request;
  assertNonEmptyString(packageName, 'Registry source-cohort package name');
  assertNonEmptyString(
    requestedVersion,
    'Registry source-cohort requested version',
  );
  const chronologyPolicy = registrySourceChronologyPolicy(packageName);
  const expectation = createRegistryProvenanceExpectation(
    {
      source: { commit: sourceCommit, repository: sourceRepository },
    },
    env,
  );
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch;
  let metadata;
  try {
    metadata = await fetchRegistryPackageMetadata(packageName, fetchImpl);
  } catch (error) {
    if (
      chronologyPolicy.provenanceRequiredFromFirstVersion === true &&
      isRegistryMetadataNotFoundError(error)
    ) {
      return {
        cutover: null,
        exactVersionAuthenticated: false,
        grandfatheredCount: 0,
        inspectedCount: 0,
        packageName,
        requestedVersion,
        sourceCommit: expectation.source.commit,
        versionCount: 0,
      };
    }
    throw error;
  }
  const { chronology, cutoverIndex, results } =
    await verifyRegistryProvenanceChronology(
      {
        expectation,
        metadata,
        packageName,
        policy: chronologyPolicy,
      },
      dependencies,
    );
  const cutoverEntry = chronology[cutoverIndex];
  if (cutoverEntry === undefined)
    throw new Error(
      `${packageName} registry chronology has no authenticated version`,
    );
  const requestedIndex = chronology.findIndex(
    entry => entry.version === requestedVersion,
  );
  if (requestedIndex !== -1 && requestedIndex < cutoverIndex) {
    throw new Error(
      `${packageName}@${requestedVersion} predates authenticated registry provenance and cannot be safely reused`,
    );
  }
  for (const { entry, evidence } of results) {
    if (
      entry.version !== requestedVersion &&
      evidence.sourceCommit === expectation.source.commit
    ) {
      throw new Error(
        `Source commit ${expectation.source.commit} is already authenticated and published as ${packageName}@${entry.version}; refusing requested version ${requestedVersion}`,
      );
    }
  }

  return {
    cutover: {
      publishedAt: cutoverEntry.publishedAt,
      version: cutoverEntry.version,
    },
    exactVersionAuthenticated: requestedIndex !== -1,
    grandfatheredCount: cutoverIndex,
    inspectedCount: results.length,
    packageName,
    requestedVersion,
    sourceCommit: expectation.source.commit,
    versionCount: chronology.length,
  };
}

/**
 * @typedef {ReturnType<typeof createRegistryPropagationDeadline>} Deadline
 * @typedef {{tarball?: unknown, attestations?: unknown, integrity?: unknown, shasum?: unknown}} RegistryDist
 * @typedef {(...args: Parameters<typeof verifyRegistryPackageDist>) => Promise<unknown>} DistCheck
 * @typedef {(item: RegistryCandidate, dist: RegistryDist, options: {deadline: Deadline | undefined, wait?: typeof sleep}) => Promise<unknown>} TarballVerifier
 */
// `deadline` is the publish set's shared propagation deadline; this function
// only forwards it, so the tarball wait of every member of one set is bounded
// together.
/**
 * @param {RegistryCandidate} item
 * @param {RegistryDist} dist
 * @param {Parameters<typeof verifyRegistryProvenance>[2]} provenanceExpectation
 * @param {{
 *   deadline?: ReturnType<typeof createRegistryPropagationDeadline>,
 *   assertRegistryDistMatches?: typeof assertRegistryDistMatches,
 *   verifyRegistryProvenance?: typeof verifyRegistryProvenance,
 *   verifyRegistryTarball?: TarballVerifier
 * }} [overrides]
 */
async function verifyRegistryPackageDist(
  item,
  dist,
  provenanceExpectation,
  {
    deadline,
    assertRegistryDistMatches: assertDistMatches = assertRegistryDistMatches,
    verifyRegistryProvenance: verifyProvenance = verifyRegistryProvenance,
    verifyRegistryTarball: verifyTarball = verifyRegistryTarball,
  } = {},
) {
  assertDistMatches(item, dist);
  await verifyTarball(item, dist, { deadline });
  // An immutable version may have been placed by an earlier failed run. Its
  // signed source commit is authenticated from the bundle; exact tarball bytes
  // establish equivalence with this release rather than mutable run identity.
  await verifyProvenance(
    item,
    dist,
    historicalProvenanceExpectation(provenanceExpectation),
  );
  return dist;
}

// `registry.deadline` is the publish set's propagation deadline. A caller that
// verifies one package on its own (not as part of a set) is its own set and
// gets its own.
/**
 * @param {RegistryCandidate} item
 * @param {Parameters<typeof verifyRegistryProvenance>[2]} provenanceExpectation
 * @param {NonNullable<Parameters<typeof verifyRegistryPackageDist>[3]> & {lookupRegistryPackageDist?: typeof lookupRegistryPackageDist, verifyRegistryPackageDist?: DistCheck, wait?: typeof sleep}} [overrides]
 */
async function verifyRegistryPackage(
  item,
  provenanceExpectation,
  {
    deadline = createRegistryPropagationDeadline(),
    assertRegistryDistMatches: assertDistMatches = assertRegistryDistMatches,
    lookupRegistryPackageDist: lookupPackageDist = lookupRegistryPackageDist,
    verifyRegistryPackageDist: verifyPackageDist = verifyRegistryPackageDist,
    verifyRegistryProvenance: verifyProvenance = verifyRegistryProvenance,
    verifyRegistryTarball: verifyTarball = verifyRegistryTarball,
    wait,
  } = {},
) {
  // npm's attestation propagation regularly exceeds one minute right after
  // publish (observed: attestations endpoint 404s ~60s in, then appears), so
  // the shared post-publish schedule (registry-propagation.mjs) must
  // comfortably outlast that lag or the cohort aborts on a package that in
  // fact published fine.
  // Byte identity is established against the manifest-pinned integrity, shasum,
  // and size, none of which change between attempts, so the tarball download is
  // not repeated once it has matched. The dist itself is re-resolved every
  // attempt: a dist without .attestations is exactly what a lagging publish
  // looks like and only a fresh lookup can observe it appear.
  let tarballVerified = false;
  /** @type {TarballVerifier} */
  const verifyTarballOnce = async (tarballItem, dist, options) => {
    // Only the byte download is safe to memoize; the dist is re-resolved every
    // attempt, so each one must still prove its tarball URL is the pinned npm
    // endpoint before the memo can vouch for the bytes behind it.
    pinnedRegistryTarballUrl(tarballItem, dist?.tarball);
    if (tarballVerified) {
      return;
    }
    await verifyTarball(tarballItem, dist, options);
    tarballVerified = true;
  };

  const outcome = await pollRegistryPropagation(
    async () => {
      const dist = await lookupPackageDist(item.targetName, item.version);
      if (dist === null) {
        return {
          detail: `${item.targetName}@${item.version} is not present in the registry`,
          settled: false,
        };
      }
      try {
        await verifyPackageDist(item, dist, provenanceExpectation, {
          assertRegistryDistMatches: assertDistMatches,
          deadline,
          verifyRegistryProvenance: verifyProvenance,
          verifyRegistryTarball: verifyTarballOnce,
        });
        return { settled: true, value: dist };
      } catch (error) {
        return {
          detail: error instanceof Error ? error.message : String(error),
          settled: false,
        };
      }
    },
    { wait },
  );
  if (outcome.settled) {
    if (outcome.firstDetail !== undefined) {
      console.log(
        `${item.targetName}@${item.version} verified on npm after ${outcome.attempts} reads; first pending: ${outcome.firstDetail}`,
      );
    }
    return outcome.value;
  }

  throw new Error(
    `Published package ${item.targetName}@${item.version} did not verify on npm after ${outcome.attempts} attempts: ${outcome.detail} (first pending: ${outcome.firstDetail})`,
  );
}

/**
 * @param {string} packageName
 * @param {string} tag
 * @param {string} version
 */
async function verifyRegistryDistTag(packageName, tag, version) {
  const resolvedVersion = await lookupRegistryDistTag(packageName, tag);
  if (resolvedVersion !== version) {
    throw new Error(
      `${packageName} dist-tag ${tag} points at ${resolvedVersion ?? '<missing>'}, expected ${version}`,
    );
  }
}

const ultramodernVersionPattern = /^(\d+\.\d+\.\d+)-ultramodern\.([1-9]\d*)$/;

/**
 * A new incorporated Modern.js base restarts the ultramodern revision counter.
 * Carrying the previous base's revision forward (3.8.1-ultramodern.5 ->
 * 3.8.2-ultramodern.6) is still forward semver, so plain ordering accepts it,
 * but it claims a release history the new base never had. A base change must
 * land on the lowest revision the new base has not used yet: normally `.1`,
 * but a cohort attempt that crashes after partially publishing (post-publish
 * verification can abort mid-cohort) leaves members already tagged on the new
 * base. Those exact versions are immutable and pinned to the crashed run's
 * provenance, so they burn their revision for the whole cohort and the
 * recovery cohort publishes at the next free revision instead.
 * @param {Pick<typeof import('semver'), 'gt'>} semver
 * @param {string} targetName
 * @param {string} candidate
 * @param {string} currentTag
 */
function assertBaseRevisionReset(
  semver,
  targetName,
  candidate,
  currentTag,
  allowedRevision = '1',
) {
  const candidateMatch = ultramodernVersionPattern.exec(candidate);
  const currentMatch = ultramodernVersionPattern.exec(currentTag);
  if (candidateMatch === null || currentMatch === null) {
    return;
  }

  const [, candidateBase, candidateRevision] = candidateMatch;
  const [, currentBase] = currentMatch;
  if (
    candidateBase === undefined ||
    currentBase === undefined ||
    !semver.gt(candidateBase, currentBase)
  ) {
    return;
  }

  if (candidateRevision !== allowedRevision) {
    const burnedNote =
      allowedRevision === '1'
        ? ''
        : ` (lower revisions at base ${candidateBase} are burned by a partially published cohort)`;
    throw new Error(
      `${targetName}@${candidate} moves the incorporated Modern.js base from ${currentBase} to ${candidateBase}; the only valid next version on a base change is ${candidateBase}-ultramodern.${allowedRevision}${burnedNote}`,
    );
  }
}

/**
 * The lowest revision the cohort may claim when it moves to a new incorporated
 * base: one past the highest revision any cohort member's current dist-tag
 * already occupies at that base (crash remnants), or `.1` when the base is
 * untouched. A member whose current dist-tag already IS the cohort version is
 * not a remnant — it is this cohort partially placed (a converge re-run after
 * a mid-cohort crash), so that revision stays claimable by the rest of the
 * cohort instead of forcing an endless revision escalation.
 * @param {Pick<typeof import('semver'), 'gt'>} semver
 * @param {string} targetName
 * @param {string} candidate
 * @param {string} currentTag
 */
/**
 * @param {string} cohortVersion
 * @param {Iterable<string | undefined>} currentTags
 */
function nextBaseChangeRevision(cohortVersion, currentTags) {
  const cohortMatch = ultramodernVersionPattern.exec(cohortVersion ?? '');
  if (cohortMatch === null) {
    return '1';
  }
  const [, cohortBase, cohortRevision] = cohortMatch;
  let burned = 0;
  for (const tag of currentTags) {
    const tagMatch = ultramodernVersionPattern.exec(tag ?? '');
    if (tagMatch === null || tagMatch[1] !== cohortBase) {
      continue;
    }
    if (tag === cohortVersion) {
      return cohortRevision;
    }
    burned = Math.max(burned, Number(tagMatch[2]));
  }
  return String(burned + 1);
}

/**
 * @typedef {{ targetName: string, version: string }} RegistryCandidate
 */

/**
 * @param {readonly RegistryCandidate[]} publishItems
 * @param {{ version: string, tag: string, dryRun: boolean, publishConcurrency?: number }} options
 * @param {Parameters<typeof verifyRegistryProvenance>[2]} provenanceExpectation
 * @param {{deadline?: Deadline, lookupRegistryDistTag?: typeof lookupRegistryDistTag, lookupRegistryPackageDist?: typeof lookupRegistryPackageDist, lookupRegistryPackument?: typeof lookupRegistryPackument, verifyRegistryPackageDist?: DistCheck}} [overrides]
 */
async function preflightRegistryPackages(
  publishItems,
  options,
  provenanceExpectation,
  {
    // One deadline for the whole preflight phase. These versions were published
    // by an earlier run, so a tarball npm lists but does not serve is waited
    // out across the set instead of once per package.
    deadline = createRegistryPropagationDeadline(),
    lookupRegistryDistTag: lookupDistTag = lookupRegistryDistTag,
    lookupRegistryPackageDist: lookupPackageDist = lookupRegistryPackageDist,
    lookupRegistryPackument: lookupPackument = lookupRegistryPackument,
    verifyRegistryPackageDist: verifyPackageDist = verifyRegistryPackageDist,
  } = {},
) {
  const failures = [];
  const { default: semver } = await import('semver');
  /** @type {Map<string, {exists: boolean, currentTag: string | undefined, dist: unknown}>} */
  const states = new Map();
  /** @type {Map<string, string | undefined>} */
  const currentTags = new Map();
  const concurrency = resolveRegistryConcurrency(options);
  /** @param {RegistryCandidate} item @param {unknown} error */
  const describeFailure = (item, error) =>
    `${item.targetName}@${item.version}: ${
      error instanceof Error ? error.message : String(error)
    }`;
  // One packument answers both phases, so it may only stand in for lookups the
  // caller has not replaced with its own implementations.
  const packumentLookup =
    lookupDistTag === lookupRegistryDistTag &&
    lookupPackageDist === lookupRegistryPackageDist
      ? lookupPackument
      : undefined;
  // `undefined`: no packument, fall back to the npm-view lookups. `null`: the
  // package itself is absent from the registry.
  /** @param {string} packageName */
  const readPackument = async packageName => {
    if (packumentLookup === undefined) {
      return undefined;
    }
    try {
      return await packumentLookup(packageName);
    } catch (error) {
      if (isRegistryMetadataNotFoundError(error)) {
        return null;
      }
      if (isThrottledRegistryMetadataError(error)) {
        throw error;
      }
      return undefined;
    }
  };

  const tagResults = await mapWithConcurrency(
    publishItems,
    concurrency,
    /** @param {RegistryCandidate} item */
    async item => {
      try {
        const packument = await readPackument(item.targetName);
        if (packument === undefined) {
          return {
            currentTag: await lookupDistTag(item.targetName, options.tag),
          };
        }
        return {
          currentTag:
            packument === null
              ? undefined
              : registryPackumentDistTag(
                  packument,
                  item.targetName,
                  options.tag,
                ),
        };
      } catch (error) {
        return { error };
      }
    },
  );
  // The base-change revision may only be computed once every member's current
  // tag is known, so this barrier stays between the two phases.
  for (const [index, item] of publishItems.entries()) {
    const result = tagResults[index];
    if (result === undefined)
      throw new Error(`Missing tag result for ${item.targetName}`);
    if ('error' in result) {
      failures.push(describeFailure(item, result.error));
      continue;
    }
    currentTags.set(item.targetName, result.currentTag);
  }
  const allowedBaseChangeRevision = nextBaseChangeRevision(
    options.version,
    currentTags.values(),
  );
  const stateResults = await mapWithConcurrency(
    publishItems,
    concurrency,
    /** @param {RegistryCandidate} item */
    async item => {
      if (!currentTags.has(item.targetName)) {
        return { skipped: true };
      }
      try {
        const currentTag = currentTags.get(item.targetName);
        const packument = await readPackument(item.targetName);
        let dist;
        if (packument === undefined) {
          dist = await lookupPackageDist(item.targetName, item.version);
        } else {
          dist =
            packument === null
              ? null
              : registryPackumentDist(packument, item.targetName, item.version);
        }
        if (dist !== null) {
          await verifyPackageDist(item, dist, provenanceExpectation, {
            deadline,
          });
          if (currentTag !== item.version) {
            throw new Error(
              `${item.targetName} dist-tag ${options.tag} points at ${currentTag ?? '<missing>'}, expected ${item.version}`,
            );
          }
          return { state: { currentTag, dist, exists: true } };
        }

        if (currentTag === item.version) {
          throw new Error(
            `${item.targetName} dist-tag ${options.tag} points at ${item.version}, but that exact registry version is absent`,
          );
        }
        if (currentTag !== undefined) {
          if (
            semver.valid(item.version) === null ||
            semver.valid(currentTag) === null
          ) {
            throw new Error(
              `${item.targetName} cannot compare candidate ${item.version} with current ${options.tag} ${currentTag} as strict semantic versions`,
            );
          }
          if (!semver.gt(item.version, currentTag)) {
            throw new Error(
              `${item.targetName}@${item.version} must be greater than current ${options.tag} ${currentTag}`,
            );
          }
          assertBaseRevisionReset(
            semver,
            item.targetName,
            item.version,
            currentTag,
            allowedBaseChangeRevision,
          );
        }
        const prefix = options.dryRun
          ? 'Dry-run registry preflight'
          : 'Registry publish preflight';
        return {
          notice: `${prefix}: ${item.targetName}@${item.version} is absent; provenance equivalence cannot be asserted before publication. Current ${options.tag}: ${currentTag ?? '<missing>'}.`,
          state: { currentTag, dist: null, exists: false },
        };
      } catch (error) {
        return { error };
      }
    },
  );
  for (const [index, item] of publishItems.entries()) {
    const result = stateResults[index];
    if (result === undefined)
      throw new Error(`Missing preflight result for ${item.targetName}`);
    if ('skipped' in result) {
      continue;
    }
    if ('error' in result) {
      failures.push(describeFailure(item, result.error));
      continue;
    }
    states.set(item.targetName, result.state);
    if (result.notice !== undefined) {
      console.log(result.notice);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      [
        `Registry publish preflight failed for ${options.version}.`,
        ...failures,
      ].join('\n'),
    );
  }
  return states;
}

/**
 * @typedef {Parameters<typeof readVerifiedPackageArtifactBytes>[0] & {artifactPath: string}} PublishArtifact
 * @typedef {{tag: string, dryRun: boolean, acceptedTools?: unknown, provenanceExpectation?: ProvenanceExpectation}} PackageOptions
 * @typedef {{lookupRegistryPackageDist?: typeof lookupRegistryPackageDist, verifyRegistryPackageDist?: DistCheck, assertRegistryDistMatches?: typeof assertRegistryDistMatches, verifyRegistryProvenance?: typeof verifyRegistryProvenance, verifyRegistryTarball?: TarballVerifier}} VerificationOverrides
 * @typedef {(artifact: PublishArtifact, bytes: Buffer, options: PackageOptions) => unknown} PublishAction
 * @param {PublishArtifact} artifact
 * @param {PackageOptions} options
 * @param {{registry?: VerificationOverrides, propagationDeadline?: Deadline, artifactReader?: typeof readVerifiedPackageArtifactBytes, publishAcceptedPackage?: PublishAction, validateAcceptedPackageDryRun?: PublishAction, wait?: typeof sleep}} [overrides]
 */
async function publishPackage(artifact, options, overrides = {}) {
  const registry = {
    assertRegistryDistMatches,
    lookupRegistryPackageDist,
    verifyRegistryPackageDist,
    verifyRegistryProvenance,
    verifyRegistryTarball,
    ...overrides.registry,
  };
  // The publish loop's shared propagation deadline, so the reuse check below
  // waits with the rest of the publish set instead of on its own window.
  const deadline =
    overrides.propagationDeadline ?? createRegistryPropagationDeadline();
  const artifactReader =
    overrides.artifactReader ?? readVerifiedPackageArtifactBytes;
  const acceptedBytes = Buffer.from(
    artifactReader(artifact, artifact.artifactPath),
  );
  const publishAcceptedPackageImpl =
    overrides.publishAcceptedPackage ?? publishAcceptedPackage;
  const validateAcceptedPackageDryRunImpl =
    overrides.validateAcceptedPackageDryRun ?? validateAcceptedPackageDryRun;
  const wait = overrides.wait ?? sleep;
  const maxAttempts = options.dryRun ? 1 : npmPublishAttempts;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const acceptedArtifact = verifyPackageArtifactBytes(
      artifact,
      acceptedBytes,
    );
    try {
      try {
        if (options.dryRun) {
          await validateAcceptedPackageDryRunImpl(
            acceptedArtifact,
            acceptedBytes,
            options,
          );
        } else {
          await publishAcceptedPackageImpl(
            acceptedArtifact,
            acceptedBytes,
            options,
          );
        }
      } finally {
        verifyPackageArtifactBytes(artifact, acceptedBytes);
      }
    } catch (error) {
      if (!options.dryRun && options.provenanceExpectation != null) {
        const dist = await registry.lookupRegistryPackageDist(
          artifact.targetName,
          artifact.version,
        );
        if (dist !== null) {
          await registry.verifyRegistryPackageDist(
            artifact,
            dist,
            options.provenanceExpectation,
            {
              assertRegistryDistMatches: registry.assertRegistryDistMatches,
              deadline,
              verifyRegistryProvenance: registry.verifyRegistryProvenance,
              verifyRegistryTarball: registry.verifyRegistryTarball,
            },
          );
          console.log(
            `Reusing byte-identical ${artifact.targetName}@${artifact.version} after npm publish returned an error`,
          );
          return artifact.targetName;
        }
      }

      const shouldRetry =
        attempt < maxAttempts && isTransientNpmPublishError(error);
      if (!shouldRetry) {
        throw error;
      }

      const delay = npmPublishRetryDelayMs * attempt;
      console.warn(
        `npm publish for ${artifact.targetName}@${artifact.version} failed with a transient registry/provenance error; retrying attempt ${
          attempt + 1
        }/${maxAttempts} in ${delay}ms.`,
      );
      await wait(delay);
      continue;
    }

    return artifact.targetName;
  }
  return artifact.targetName;
}

const cohortVerificationFailureBudget = 3;

// Consumer: accept-bleedingdev-release.yml, the only post-publication wait.
// Polls every member until npm serves the exact accepted bytes with provenance
// from the trusted workflow and `tag` names the cohort version, then returns
// each verified dist so the caller can authenticate the exact signed
// invocation. The caller supplies the expectation of the run that published,
// never of the run that verifies.
/**
 * @typedef {{packages: readonly RegistryCandidate[], release: {version: string}}} Cohort
 * @param {Cohort} manifest
 * @param {{tag: string, provenanceExpectation?: Parameters<typeof verifyRegistryProvenance>[2], publishConcurrency?: number}} options
 * @param {{deadline?: Deadline, verifyRegistryDistTag: typeof verifyRegistryDistTag, verifyRegistryPackage: (item: RegistryCandidate, expectation: Parameters<typeof verifyRegistryProvenance>[2], options: {deadline: Deadline}) => Promise<unknown>}} [registry]
 */
async function validateRegistryCohort(
  manifest,
  options,
  registry = { verifyRegistryDistTag, verifyRegistryPackage },
  now = () => performance.now(),
) {
  const provenanceExpectation = options.provenanceExpectation;
  assertPlainObject(
    provenanceExpectation,
    'Registry cohort provenance expectation',
  );
  // One deadline for the whole published cohort: the tarball wait of all 50
  // members (concurrency 8) ends together, so the cohort cannot multiply one
  // propagation window into the job timeout.
  const deadline = registry.deadline ?? createRegistryPropagationDeadline();
  let failureCount = 0;
  const outcomes = await mapWithConcurrency(
    manifest.packages,
    resolveRegistryConcurrency(options),
    /** @param {RegistryCandidate} item */
    async item => {
      // Every member keeps its full packument read schedule, but once this many
      // have definitively failed the cohort cannot become coherent, so the
      // remaining windows would only burn the job timeout.
      if (failureCount >= cohortVerificationFailureBudget) {
        return { unverified: true };
      }
      const startedAt = now();
      const elapsed = () => `${((now() - startedAt) / 1000).toFixed(1)}s`;
      try {
        const dist = await registry.verifyRegistryPackage(
          item,
          provenanceExpectation,
          { deadline },
        );
        await registry.verifyRegistryDistTag(
          item.targetName,
          options.tag,
          manifest.release.version,
        );
        console.log(`Registry verified ${item.targetName} in ${elapsed()}`);
        return { dist };
      } catch (error) {
        failureCount += 1;
        console.log(
          `Registry verification failed for ${item.targetName} after ${elapsed()}`,
        );
        return { error };
      }
    },
  );

  const failures = [];
  const verified = new Map();
  let unverified = 0;
  for (const [index, item] of manifest.packages.entries()) {
    const outcome = outcomes[index];
    if (outcome === undefined)
      throw new Error(`Missing verification result for ${item.targetName}`);
    if (outcome.unverified === true) {
      unverified += 1;
      continue;
    }
    if ('error' in outcome) {
      failures.push(
        `${item.targetName}@${manifest.release.version}: ${
          outcome.error instanceof Error
            ? outcome.error.message
            : String(outcome.error)
        }`,
      );
    } else {
      verified.set(item.targetName, outcome.dist);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      [
        `Registry cohort validation failed for ${manifest.release.version}.`,
        `The ${options.tag} dist-tag is not coherent for the full cohort.`,
        ...failures,
        ...(unverified > 0
          ? [
              `Stopped after ${cohortVerificationFailureBudget} failed members; ${unverified} remaining member(s) were left unverified.`,
            ]
          : []),
      ].join('\n'),
    );
  }
  return verified;
}

// Consumer: accept-bleedingdev-release.yml, after validateRegistryCohort has
// proven the origin. Installers read a CDN copy that can trail the origin by
// up to its max-age, so the published checks start only once that copy lists
// the version at `tag` for every member. The reads are cheap and run for all
// members at once, so the cohort waits out one schedule, not one per slot.
/**
 * @param {Cohort} manifest
 * @param {{tag: string}} options
 * @param {{readInstallView?: typeof readRegistryInstallView, wait?: typeof sleep}} [overrides]
 */
async function awaitRegistryInstallView(
  manifest,
  { tag },
  { readInstallView = readRegistryInstallView, wait } = {},
) {
  const version = manifest.release.version;
  const outcomes = await mapWithConcurrency(
    manifest.packages,
    manifest.packages.length,
    /** @param {RegistryCandidate} item */
    async item => ({
      item,
      outcome: await pollRegistryPropagation(
        () => readInstallView(item.targetName, tag, version),
        { wait },
      ),
    }),
  );
  const pending = outcomes.filter(({ outcome }) => outcome.settled === false);
  if (pending.length > 0) {
    throw new Error(
      [
        `npm install metadata never served ${version} at ${tag} for ${pending.length} member(s), although the origin does.`,
        ...pending.map(({ outcome }) => outcome.detail),
      ].join('\n'),
    );
  }
}

// Returns once npm has accepted every tarball. Reading the cohort back from
// npm is accept-bleedingdev-release.yml's first job, under the same provenance
// predicate as this run, so it waits on npm's propagation once, outside the
// run that publishes.
/**
 * @typedef {Readonly<Record<string, readonly string[]>>} DependencyGraph
 * @typedef {Parameters<typeof createRegistryProvenanceExpectation>[0] & {release: {version: string, tag: string}, publishOrder: readonly string[], dependencyGraph: DependencyGraph, aliases?: Readonly<Record<string, string>>, tools: unknown}} PublishManifest
 * @param {{manifest: PublishManifest, packages: readonly PublishArtifact[]}} releaseArtifacts
 * @param {Parameters<typeof preflightRegistryPackages>[1]} options
 * @param {VerificationOverrides & {
 *   lookupRegistryDistTag?: typeof lookupRegistryDistTag,
 *   lookupRegistryPackument?: typeof lookupRegistryPackument,
 *   preflightTrustedPublishingPackages?: typeof preflightTrustedPublishingPackages,
 *   preflightRegistryPackages?: typeof preflightRegistryPackages,
 *   publishPackage?: typeof publishPackage,
 *   verifyPackageArtifact?: typeof verifyPackageArtifact,
 *   validateRegistryCohort?: typeof validateRegistryCohort,
 *   verifyRegistryDistTag?: typeof verifyRegistryDistTag,
 *   verifyRegistryPackage?: typeof verifyRegistryPackage,
 *   trustedPublishing?: object
 * }} [overrides]
 */
async function publishManifestPackages(
  releaseArtifacts,
  options,
  overrides = {},
) {
  const registry = {
    assertRegistryDistMatches,
    lookupRegistryDistTag,
    lookupRegistryPackageDist,
    lookupRegistryPackument,
    preflightTrustedPublishingPackages,
    preflightRegistryPackages,
    publishPackage,
    verifyPackageArtifact,
    verifyRegistryPackageDist,
    verifyRegistryProvenance,
    verifyRegistryTarball,
    ...overrides,
  };
  assertVerifiedReleaseArtifacts(releaseArtifacts);
  const { manifest } = releaseArtifacts;
  if (
    manifest.release.version !== options.version ||
    manifest.release.tag !== options.tag
  ) {
    throw new Error(
      `Verified release ${manifest.release.version} (${manifest.release.tag}) does not match publish request ${options.version} (${options.tag})`,
    );
  }
  const provenanceExpectation = createRegistryProvenanceExpectation(manifest);

  const artifactsByTarget = new Map(
    releaseArtifacts.packages.map(item => [item.targetName, item]),
  );
  const publishItems = manifest.publishOrder.map(targetName => {
    const artifact = artifactsByTarget.get(targetName);
    if (artifact === undefined) {
      throw new Error(`Verified release is missing artifact ${targetName}`);
    }
    return artifact;
  });

  for (const artifact of publishItems) {
    registry.verifyPackageArtifact(artifact, artifact.artifactPath);
  }
  const preflight = await registry.preflightRegistryPackages(
    publishItems,
    options,
    provenanceExpectation,
    {
      lookupRegistryDistTag: registry.lookupRegistryDistTag,
      lookupRegistryPackageDist: registry.lookupRegistryPackageDist,
      lookupRegistryPackument: registry.lookupRegistryPackument,
      verifyRegistryPackageDist: registry.verifyRegistryPackageDist,
    },
  );
  const absentPublishItems = publishItems.filter(
    item => preflight.get(item.targetName)?.exists !== true,
  );
  if (!options.dryRun && absentPublishItems.length > 0) {
    await registry.preflightTrustedPublishingPackages(
      absentPublishItems,
      options,
      overrides.trustedPublishing,
    );
  }

  // One propagation deadline for this publish loop: every reuse check after an
  // npm publish error shares it, so a cohort that errors on many packages
  // still waits out one propagation window in total.
  const propagationDeadline = createRegistryPropagationDeadline();
  const createTarget =
    manifest.aliases?.[ultramodernCreateSourceName] ??
    ultramodernCreateSourceName;
  const members = publishItems.filter(item => item.targetName !== createTarget);
  const create = publishItems.filter(item => item.targetName === createTarget);
  const concurrency = resolveRegistryConcurrency(options);
  console.log(
    `Publishing ${publishItems.length} immutable package artifact(s): ${members.length} at concurrency ${concurrency}, each once npm accepted its dependencies${create.length > 0 ? `, then ${createTarget}` : ''}`,
  );
  /** @param {PublishArtifact} artifact */
  const publishOne = async artifact => {
    const state = preflight.get(artifact.targetName);
    if (state === undefined) {
      throw new Error(
        `Registry preflight omitted ${artifact.targetName}@${artifact.version}`,
      );
    }
    if (!options.dryRun && state.exists) {
      console.log(
        `Reusing byte-identical ${artifact.targetName}@${artifact.version} for full-cohort publish`,
      );
      return;
    }

    const publishedName = await registry.publishPackage(
      artifact,
      {
        ...options,
        acceptedTools: manifest.tools,
        provenanceExpectation,
      },
      { propagationDeadline },
    );
    console.log(
      options.dryRun
        ? `Dry-run validated ${publishedName}@${artifact.version}`
        : `Published ${publishedName}@${artifact.version}`,
    );
    registry.verifyPackageArtifact(artifact, artifact.artifactPath);
  };
  // A member is sent only after npm accepted every cohort package it depends
  // on, and once one upload has failed none starts, so neither a running nor a
  // failed publish leaves a package on npm whose dependency is missing. There
  // is no barrier per dependency level: a member waits for its own
  // dependencies, never for an unrelated slower upload. create, the package
  // users install the cohort through, starts only after every other member
  // was accepted.
  await publishAfterDependencies(
    members,
    manifest.dependencyGraph,
    concurrency,
    publishOne,
  );
  for (const artifact of create) {
    await publishOne(artifact);
  }
}

// Runs `publish` for each item once every dependency of it in `graph` has
// returned successfully, at most `limit` at a time; among the items that are
// ready, the earliest in `items` starts first. After the first failure no item
// starts; the ones already running finish and that first error is thrown.
/**
 * @param {readonly PublishArtifact[]} items
 * @param {DependencyGraph} graph
 * @param {number} limit
 * @param {(item: PublishArtifact) => Promise<void>} publish
 * @returns {Promise<void>}
 */
function publishAfterDependencies(items, graph, limit, publish) {
  const waiting = [...items];
  const accepted = new Set();
  let running = 0;
  /** @type {{error: unknown} | undefined} */
  let failure;
  return new Promise((resolve, reject) => {
    const startReady = () => {
      for (let index = 0; ; ) {
        if (failure !== undefined || running >= limit) {
          break;
        }
        const item = waiting[index];
        if (item === undefined) break;
        if (!(graph[item.targetName] ?? []).every(name => accepted.has(name))) {
          index += 1;
          continue;
        }
        waiting.splice(index, 1);
        running += 1;
        Promise.resolve()
          .then(() => publish(item))
          .then(
            () => accepted.add(item.targetName),
            error => {
              failure ??= { error };
            },
          )
          .finally(() => {
            running -= 1;
            startReady();
          });
      }
      if (running > 0) {
        return;
      }
      if (failure !== undefined) {
        reject(failure.error);
      } else if (waiting.length > 0) {
        reject(
          new Error(
            `Cohort members depend on packages this publish never accepted: ${waiting
              .map(item => item.targetName)
              .join(', ')}`,
          ),
        );
      } else {
        resolve();
      }
    };
    startReady();
  });
}

export {
  assertRegistryDistMatches,
  assertRegistrySourceCommitUnpublished,
  awaitRegistryInstallView,
  createRegistryProvenanceExpectation,
  extractTarball,
  isRegistryNotFoundError,
  isTransientNpmPublishError,
  lookupRegistryDistTag,
  lookupRegistryPackageDist,
  lookupRegistryPackument,
  mapWithConcurrency,
  packageExists,
  packSourcePackage,
  preflightRegistryPackages,
  publishManifestPackages,
  publishPackage,
  validateRegistryCohort,
  verifyRegistryDistTag,
  verifyRegistryPackage,
  verifyRegistryPackageDist,
  verifyRegistryProvenance,
  verifyRegistryProvenanceChronology,
  verifyRegistryTarball,
};
