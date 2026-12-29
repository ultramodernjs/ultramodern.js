import path from 'node:path';
import {
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  ULTRAMODERN_BUILD_ARTIFACT_FILE,
} from '@modern-js/backend-federation-contracts';
import { fs as fse } from '@modern-js/utils';
import { createCloudflareOutputPlan } from '../cloudflare-output-plan';
import { assertCloudflareOutput } from '../cloudflare-output-verifier/index';
import { getDeployStagingDirectory } from '../deploy-output/target';
import {
  emitCloudflareStagedReleaseEnvelope,
  emitFrameworkMicroVerticalReleaseEnvelope,
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  stageCloudflareReleaseEnvelope,
  verifyBuildOutputReleaseEnvelope,
  verifyCloudflareReleaseEnvelopeStaging,
} from '../release-envelope/framework-output';
import {
  copyCloudflareArtifacts,
  copyCloudflareD1Migrations,
  copyCloudflarePublicAssets,
  getCloudflareArtifacts,
  getCloudflarePublicAssets,
  removeHiddenSourceMaps,
} from './artifacts';
import {
  ROUTE_SPEC_FILE,
  ROUTE_SPEC_OUTPUT,
  WORKER_BUNDLE_DIRECTORY,
} from './constants';
import { resolveWorkerDeliveryUnitStamp } from './delivery-unit';
import type { CreateCloudflarePreset } from './types';
import { bundleWorkerRuntime, renderWorkerEntry } from './worker-entry';
import {
  createWorkerManifest,
  getPublicAssetExcludes,
  shouldCopyToPublicAssets,
  shouldCopyToWorkerBundle,
} from './worker-manifest';
import { createWranglerConfig } from './wrangler-config';

export const createCloudflarePreset: CreateCloudflarePreset = ({
  api,
  appContext,
  modernConfig,
}) => {
  const { apiOnly, appDirectory, distDirectory } = appContext;

  const outputDirectory = getDeployStagingDirectory(appContext, 'cloudflare');
  const outputPlan = createCloudflareOutputPlan(outputDirectory);
  const publicDirectory = outputPlan.paths.publicAssets;
  const workerEntryPath = outputPlan.paths.workerEntry;
  const workerManifestPath = outputPlan.paths.workerManifest;
  const routeSpecOutputPath = path.join(outputDirectory, ROUTE_SPEC_OUTPUT);
  const wranglerConfigPath = outputPlan.paths.wranglerConfig;
  const cloudflareArtifacts = getCloudflareArtifacts(modernConfig);
  const publicAssetExcludes = getPublicAssetExcludes(
    appDirectory,
    modernConfig,
  );
  const releaseEnvelopeEnabled = api.isPluginExists(
    '@modern-js/ultramodern-release-envelope',
  );
  let hasReleaseEnvelope = false;
  let declaredPublicAssets: string[] = [];

  return {
    async writeOutput() {
      if (releaseEnvelopeEnabled) {
        await emitFrameworkMicroVerticalReleaseEnvelope({
          apiOnly,
          appDirectory,
          distDirectory,
          ...(modernConfig.deploy?.releaseEnvelopeRole === undefined
            ? {}
            : { role: modernConfig.deploy.releaseEnvelopeRole }),
          target: 'cloudflare',
        });
      }
      if (releaseEnvelopeEnabled) {
        await verifyBuildOutputReleaseEnvelope(distDirectory, 'cloudflare');
      }
      await fse.copy(distDirectory, publicDirectory, {
        filter: src => {
          const relativePath = path
            .relative(distDirectory, src)
            .replace(/\\/gu, '/');
          // API-only builds emit server modules at arbitrary paths under dist,
          // including transitive imports outside api/. Only the framework's
          // published backend contract belongs beside the explicit public tree.
          if (
            apiOnly &&
            relativePath !== '' &&
            ![
              BACKEND_FEDERATION_MANIFEST_FILE,
              BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
              ULTRAMODERN_BUILD_ARTIFACT_FILE,
            ].includes(relativePath)
          ) {
            return false;
          }
          return (
            relativePath !== 'release' &&
            !relativePath.startsWith('release/') &&
            relativePath !== 'public' &&
            !relativePath.startsWith('public/') &&
            shouldCopyToPublicAssets(src, distDirectory, publicAssetExcludes)
          );
        },
      });
      // App-owned public files are staged after this and are never filtered.
      await removeHiddenSourceMaps(publicDirectory);
      const generatedPublicDirectory = path.join(distDirectory, 'public');
      if (await fse.pathExists(generatedPublicDirectory)) {
        await fse.copy(generatedPublicDirectory, publicDirectory, {
          filter: src => {
            const relativePath = path
              .relative(generatedPublicDirectory, src)
              .replace(/\\/gu, '/');
            return (
              relativePath !== 'release' &&
              !relativePath.startsWith('release/') &&
              shouldCopyToPublicAssets(
                src,
                generatedPublicDirectory,
                publicAssetExcludes,
              )
            );
          },
        });
      }
      await fse.ensureDir(path.dirname(workerEntryPath));
      await fse.ensureDir(path.dirname(workerManifestPath));

      const routeSpecSourcePath = path.join(distDirectory, ROUTE_SPEC_FILE);
      if (await fse.pathExists(routeSpecSourcePath)) {
        await fse.copy(routeSpecSourcePath, routeSpecOutputPath);
      }

      const workerBundleSourceDirectory = path.join(
        distDirectory,
        WORKER_BUNDLE_DIRECTORY,
      );
      const workerBundleOutputDirectory = outputPlan.paths.workerBundle;
      if (await fse.pathExists(workerBundleSourceDirectory)) {
        await fse.copy(
          workerBundleSourceDirectory,
          workerBundleOutputDirectory,
          {
            filter: src =>
              shouldCopyToWorkerBundle(src, workerBundleSourceDirectory),
          },
        );
        await fse.writeJSON(
          outputPlan.paths.workerPackage,
          outputPlan.packages.worker,
        );
      }
      await copyCloudflareArtifacts(
        appDirectory,
        outputDirectory,
        cloudflareArtifacts,
      );
      declaredPublicAssets = await copyCloudflarePublicAssets(
        appDirectory,
        outputDirectory,
        getCloudflarePublicAssets(modernConfig),
      );
      await copyCloudflareD1Migrations(
        appDirectory,
        outputDirectory,
        modernConfig,
      );

      await fse.writeJSON(
        wranglerConfigPath,
        createWranglerConfig(appDirectory, modernConfig),
        {
          spaces: 2,
        },
      );

      const deliveryUnitStamp = await resolveWorkerDeliveryUnitStamp(
        appDirectory,
        distDirectory,
      );
      await fse.writeJSON(
        workerManifestPath,
        await createWorkerManifest(
          outputDirectory,
          modernConfig,
          appContext,
          deliveryUnitStamp,
        ),
        {
          spaces: 2,
        },
      );
      await fse.writeJSON(
        outputPlan.paths.outputPackage,
        outputPlan.packages.output,
      );
      hasReleaseEnvelope =
        releaseEnvelopeEnabled &&
        Boolean(
          await stageCloudflareReleaseEnvelope({
            distDirectory,
            outputDirectory,
          }),
        );
    },
    async genEntry() {
      const runtime = await bundleWorkerRuntime();
      const manifest = await fse.readJSON(workerManifestPath);
      await fse.writeFile(
        workerEntryPath,
        renderWorkerEntry(runtime, manifest),
      );
      const topologyDeliveryUnit = await resolveWorkerDeliveryUnitStamp(
        appDirectory,
        distDirectory,
      );
      await assertCloudflareOutput({
        outputDirectory,
        importWorker: false,
        ...(topologyDeliveryUnit !== undefined
          ? { deliveryUnit: topologyDeliveryUnit }
          : {}),
      });
      if (hasReleaseEnvelope) {
        await emitCloudflareStagedReleaseEnvelope({
          declaredPublicAssets,
          distDirectory,
          outputDirectory,
        });
        await verifyCloudflareReleaseEnvelopeStaging(outputDirectory);
      } else if (
        await fse.pathExists(
          path.join(outputDirectory, MICROVERTICAL_RELEASE_ENVELOPE_PATH),
        )
      ) {
        throw new Error(
          '[ultramodern-release-envelope] Cloudflare staging contains an envelope not selected from this MicroVertical build.',
        );
      }
    },
  };
};
