import path from 'node:path';
import { fs as fse, logger } from '@modern-js/utils';
import { createCloudflareOutputPlan } from '../cloudflare-output-plan';
import { assertCloudflareOutput } from '../cloudflare-output-verifier/index';
import { getDeployStagingDirectory } from '../deploy-output/target';
import { assertDeploymentSource } from '../release-envelope/deployment-source';
import { pathPresent } from '../release-envelope/framework-files';
import {
  emitCloudflareStagedReleaseEnvelope,
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  stageCloudflareReleaseEnvelope,
  verifyCloudflareReleaseEnvelopeStaging,
} from '../release-envelope/framework-output';
import {
  copyCloudflareArtifacts,
  copyCloudflareD1Migrations,
  getCloudflareArtifacts,
} from './artifacts';
import { WORKER_BUNDLE_DIRECTORY } from './constants';
import { resolveWorkerDeliveryUnitStamp } from './delivery-unit';
import { resolveCloudflareMode } from './mode';
import {
  type CloudflarePublication,
  stageCloudflarePublication,
  verifyCloudflarePublication,
} from './publication';
import { assertStaticCapabilities } from './static-capabilities';
import { createStaticHeaders } from './static-headers';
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
  const { appDirectory, distDirectory } = appContext;
  const outputDirectory = getDeployStagingDirectory(appContext, 'cloudflare');
  const mode = resolveCloudflareMode(modernConfig.deploy?.worker);
  const plan = createCloudflareOutputPlan(outputDirectory, mode);
  const releaseEnvelopeEnabled = api.isPluginExists(
    '@modern-js/ultramodern-release-envelope',
  );
  let hasReleaseEnvelope = false;
  let publication: CloudflarePublication;
  let headers: string | undefined;
  let wrangler: string;

  return {
    async writeOutput() {
      if (releaseEnvelopeEnabled) {
        const source = await stageCloudflareReleaseEnvelope({
          distDirectory,
          outputDirectory,
          mode,
        });
        await assertDeploymentSource(
          source,
          appContext,
          modernConfig.deploy?.releaseEnvelopeRole,
        );
        hasReleaseEnvelope = source !== undefined;
      }
      if (mode === 'assets-only')
        await assertStaticCapabilities(appContext, modernConfig);
      wrangler = `${JSON.stringify(createWranglerConfig(appDirectory, modernConfig, mode), null, 2)}\n`;
      publication = await stageCloudflarePublication({
        appContext,
        modernConfig,
        outputDirectory,
        mode,
      });
      if (plan.mode === 'assets-only') {
        headers = createStaticHeaders(modernConfig, publication);
        if (headers !== undefined) {
          await fse.writeFile(
            path.join(plan.paths.publicAssets, '_headers'),
            headers,
            { flag: 'wx' },
          );
        }
      } else {
        const { paths, packages } = plan;
        await fse.ensureDir(path.dirname(paths.workerEntry));
        const bundles = path.join(distDirectory, WORKER_BUNDLE_DIRECTORY);
        if (await fse.pathExists(bundles)) {
          await fse.copy(bundles, paths.workerBundle, {
            filter: src => shouldCopyToWorkerBundle(src, bundles),
          });
          await fse.writeJSON(paths.workerPackage, packages.worker);
        }
        await copyCloudflareArtifacts(
          appDirectory,
          outputDirectory,
          getCloudflareArtifacts(modernConfig),
        );
        await copyCloudflareD1Migrations(
          appDirectory,
          outputDirectory,
          modernConfig,
        );
        const stamp = await resolveWorkerDeliveryUnitStamp(
          appDirectory,
          distDirectory,
        );
        const manifest = await createWorkerManifest(
          outputDirectory,
          modernConfig,
          appContext,
          stamp,
        );
        await fse.writeJSON(paths.workerManifest, manifest, { spaces: 2 });
        await fse.writeJSON(paths.outputPackage, packages.output);
      }
      await fse.writeFile(plan.paths.wranglerConfig, wrangler);
    },
    async genEntry() {
      if (plan.mode === 'worker') {
        const runtime = await bundleWorkerRuntime();
        const manifest = await fse.readJSON(plan.paths.workerManifest);
        await fse.writeFile(
          plan.paths.workerEntry,
          renderWorkerEntry(runtime, manifest),
        );
      }
      await verifyCloudflarePublication({
        outputDirectory,
        publication,
        ...(headers !== undefined ? { headers } : {}),
      });
      if (
        (await fse.readFile(plan.paths.wranglerConfig, 'utf8')) !== wrangler
      ) {
        throw new Error('Cloudflare wrangler.json changed during staging.');
      }
      if (hasReleaseEnvelope) {
        await emitCloudflareStagedReleaseEnvelope({
          publication,
          mode,
          declaredPublicAssets: publication.declaredPublicAssets,
          distDirectory,
          outputDirectory,
        });
        // The assets-only verifier checks the envelope and its declared identity together.
        if (mode === 'worker')
          await verifyCloudflareReleaseEnvelopeStaging(outputDirectory, mode);
      } else if (
        await pathPresent(
          path.join(outputDirectory, MICROVERTICAL_RELEASE_ENVELOPE_PATH),
        )
      ) {
        throw new Error(
          '[ultramodern-release-envelope] Cloudflare staging contains an envelope not selected from this MicroVertical build.',
        );
      }
      const deliveryUnit = await resolveWorkerDeliveryUnitStamp(
        appDirectory,
        distDirectory,
      );
      await assertCloudflareOutput({
        outputDirectory,
        mode,
        importWorker: false,
        ...(deliveryUnit !== undefined ? { deliveryUnit } : {}),
      });
      if (mode === 'worker' && modernConfig.deploy?.worker?.ssr === false) {
        logger.info(
          "Cloudflare: Worker (request SSR off). For a fully prerendered site, set deploy.worker.mode to 'assets-only'.",
        );
      }
    },
  };
};
