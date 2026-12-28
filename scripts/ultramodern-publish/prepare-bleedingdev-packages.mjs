#!/usr/bin/env node
// Consumer: publish-bleedingdev.yml immutable cohort staging, publish, and registry verification.
import { isDirectRun } from './lib/direct-run.mjs';
import { parseArgs } from './lib/prepare-bleedingdev-packages/options.mjs';
import { prepareBleedingdevPackages } from './lib/prepare-bleedingdev-packages/workflow.mjs';

export { validateFullCohortManifest } from './lib/prepare-bleedingdev-packages/manifest.mjs';
export {
  loadNpmPublishingRuntime,
  publishAcceptedPackage,
  requestTrustedPublishingToken,
  validateAcceptedPackageDryRun,
} from './lib/prepare-bleedingdev-packages/npm-buffer-publisher.mjs';
export {
  loadNpmSigstoreVerifier,
  verifySigstoreBundle,
} from './lib/prepare-bleedingdev-packages/provenance.mjs';
export {
  assertRegistryDistMatches,
  assertRegistrySourceCommitUnpublished,
  createRegistryProvenanceExpectation,
  isTransientNpmPublishError,
  preflightRegistryPackages,
  publishManifestPackages,
  publishPackage,
  validateRegistryCohort,
  verifyRegistryPackage,
  verifyRegistryPackageDist,
  verifyRegistryProvenance,
  verifyRegistryTarball,
} from './lib/prepare-bleedingdev-packages/registry.mjs';
export {
  computeCohortDigest,
  createReleaseArtifacts,
  readVerifiedPackageArtifactBytes,
  resolveSourceIdentity,
  resolveToolVersions,
  validateReleaseManifest,
  verifyPackageArtifact,
  verifyReleaseArtifacts,
} from './lib/prepare-bleedingdev-packages/release-artifacts.mjs';

async function main() {
  const options = parseArgs(process.argv.slice(2));
  await prepareBleedingdevPackages(options);
}

if (isDirectRun(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

export { parseArgs };
