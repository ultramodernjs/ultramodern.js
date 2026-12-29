import path from 'node:path';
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
  getCloudflareArtifacts,
} from './artifacts';
import { WORKER_BUNDLE_DIRECTORY } from './constants';
import { resolveWorkerDeliveryUnitStamp } from './delivery-unit';
import {
  stageCloudflarePublication,
  verifyCloudflarePublication,
} from './publication';
import type { CreateCloudflarePreset } from './types';
import { bundleWorkerRuntime, renderWorkerEntry } from './worker-entry';
import {
  createWorkerManifest,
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
  const workerEntryPath = outputPlan.paths.workerEntry;
  const workerManifestPath = outputPlan.paths.workerManifest;
  const wranglerConfigPath = outputPlan.paths.wranglerConfig;
  const cloudflareArtifacts = getCloudflareArtifacts(modernConfig);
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
      const publication = await stageCloudflarePublication({
        appContext,
        modernConfig,
        outputDirectory,
        mode: 'worker',
      });
      declaredPublicAssets = publication.declaredPublicAssets;
      await fse.ensureDir(path.dirname(workerEntryPath));
      await fse.ensureDir(path.dirname(workerManifestPath));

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
      await copyCloudflareD1Migrations(
        appDirectory,
        outputDirectory,
        modernConfig,
      );

      await verifyCloudflarePublication({ outputDirectory, publication });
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
