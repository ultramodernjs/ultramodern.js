import fs from 'node:fs/promises';
import path from 'node:path';
import type { CloudflarePublicationMode } from '../cloudflare/mode';
import {
  type CloudflareOutputPlan,
  createCloudflareOutputPlan,
} from '../cloudflare-output-plan';
import { pathPresent } from '../release-envelope/framework-files';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  readFrameworkMicroVerticalReleaseEnvelope,
} from '../release-envelope/framework-output';
import { MICROVERTICAL_RELEASE_ENVELOPE_KIND } from '../release-envelope/types';
import type { CloudflareDeliveryUnitIdentity } from './identity';
import { verifyDeliveryUnitIdentity } from './identity';
import type {
  CloudflareOutputVerifierIssue,
  CloudflareOutputVerifierResult,
  JsonObject,
} from './issues';
import { addIssue, assertEqual } from './issues';
import { verifyManifestShape } from './manifest';
import { verifyStaticOutput } from './static-output';
import {
  getEffectBffWorker,
  getWorkerBundleReferences,
  missingWorkerBundleMessage,
  resolveWorkerBundleReference,
  verifyWorkerBundleReferences,
  verifyWorkerImport,
} from './worker-bundles';
import { verifyWranglerOutput } from './wrangler';

export type { CloudflareDeliveryUnitIdentity } from './identity';
export type {
  CloudflareOutputVerifierIssue,
  CloudflareOutputVerifierIssueCode,
  CloudflareOutputVerifierResult,
} from './issues';
export {
  type VerifyCloudflareOutputMutationPolicyOptions,
  verifyCloudflareOutputMutationPolicy,
} from './mutation-policy';

export interface VerifyCloudflareOutputOptions {
  outputDirectory: string;
  /** Defaults to Worker. The CLI can select assets-only from a verified staged release. */
  mode?: CloudflarePublicationMode | 'from-release';
  importWorker?: boolean;
  /**
   * Topology-declared delivery-unit record (from the workspace compact config).
   * Must match the Worker manifest stamp or the staged assets-only release.
   */
  deliveryUnit?: CloudflareDeliveryUnitIdentity;
}

const hasFile = async (filePath: string) =>
  (await fs.stat(filePath, { throwIfNoEntry: false }))?.isFile() === true;

const readJson = async (filePath: string) =>
  JSON.parse(await fs.readFile(filePath, 'utf-8')) as JsonObject;

export const verifyCloudflareOutput = async (
  options: VerifyCloudflareOutputOptions,
): Promise<CloudflareOutputVerifierResult> => {
  const outputDirectory = path.resolve(options.outputDirectory);
  const issues: CloudflareOutputVerifierIssue[] = [];
  let { mode } = options;
  if (mode === 'from-release') {
    // A missing main is a damaged Worker, not a request for static hosting.
    mode = 'worker';
    try {
      if (await pathPresent(outputDirectory)) {
        const release = await readFrameworkMicroVerticalReleaseEnvelope({
          artifactRoot: outputDirectory,
          expectedTarget: 'cloudflare',
        });
        const documents =
          release?.kind === MICROVERTICAL_RELEASE_ENVELOPE_KIND
            ? release.surfaces.staticDocuments
            : undefined;
        if (documents !== undefined && documents.phase !== 'staged') {
          throw new Error(
            'Cloudflare static documents require a staged release, not build output.',
          );
        }
        if (documents?.mode === 'assets-only') mode = 'assets-only';
      }
    } catch (error) {
      addIssue(issues, {
        code: 'invalid-release',
        message: error instanceof Error ? error.message : String(error),
        path: path.join(outputDirectory, MICROVERTICAL_RELEASE_ENVELOPE_PATH),
      });
      return { ok: false, issues };
    }
  }
  const outputPlan = createCloudflareOutputPlan(outputDirectory, mode);

  for (const relativePath of outputPlan.requiredFiles) {
    const filePath = path.join(outputDirectory, relativePath);
    if (!(await hasFile(filePath))) {
      addIssue(issues, {
        code: 'missing-file',
        message: `Cloudflare output is missing ${relativePath}.`,
        path: filePath,
      });
    }
  }

  if (await hasFile(outputPlan.paths.wranglerConfig)) {
    await verifyWranglerOutput(issues, outputPlan);
  }
  for (const leakedPath of outputPlan.publicLeakDirectories) {
    const publicPath = path.join(outputPlan.paths.publicAssets, leakedPath);
    if (await pathPresent(publicPath)) {
      addIssue(issues, {
        code: 'public-output-leak',
        message: `Framework-owned ${leakedPath} output leaked into public assets.`,
        path: publicPath,
      });
    }
  }

  if (outputPlan.mode === 'assets-only') {
    await verifyStaticOutput(issues, outputPlan, options.deliveryUnit);
  } else {
    await verifyWorkerOutput(issues, outputPlan, options);
  }
  return { ok: issues.length === 0, issues };
};

async function verifyWorkerOutput(
  issues: CloudflareOutputVerifierIssue[],
  outputPlan: Extract<CloudflareOutputPlan, { mode: 'worker' }>,
  options: VerifyCloudflareOutputOptions,
) {
  const { outputDirectory } = outputPlan;
  const manifestPath = outputPlan.paths.workerManifest;
  const packagePath = outputPlan.paths.outputPackage;
  const workerPackagePath = outputPlan.paths.workerPackage;

  const manifest = (await hasFile(manifestPath))
    ? await readJson(manifestPath)
    : undefined;
  const outputPackage = (await hasFile(packagePath))
    ? await readJson(packagePath)
    : undefined;
  const workerPackage = (await hasFile(workerPackagePath))
    ? await readJson(workerPackagePath)
    : undefined;

  if (manifest !== undefined) {
    verifyManifestShape(issues, manifest, manifestPath);
    verifyDeliveryUnitIdentity(
      issues,
      manifest,
      manifestPath,
      options.deliveryUnit,
    );

    const workerReferences = getWorkerBundleReferences(manifest);
    const dependencies: unknown = workerPackage?.['dependencies'];
    const providedWorkerPackages = new Set(
      dependencies !== null && typeof dependencies === 'object'
        ? Object.keys(dependencies)
        : [],
    );
    if (workerReferences.length > 0 && !(await hasFile(workerPackagePath))) {
      addIssue(issues, {
        code: 'missing-file',
        message:
          'Cloudflare output is missing worker/package.json for referenced worker bundles.',
        path: workerPackagePath,
      });
    }

    if (
      manifest['bff']?.runtimeFramework === 'effect' &&
      (getEffectBffWorker(manifest) ?? '') === ''
    ) {
      addIssue(issues, {
        code: 'missing-worker-bundle',
        message:
          'Cloudflare Effect BFF manifest points to a missing worker bundle.',
      });
    }

    for (const workerReference of workerReferences) {
      const resolvedWorker = resolveWorkerBundleReference(
        issues,
        outputDirectory,
        workerReference,
        manifestPath,
      );
      if (resolvedWorker === null) {
        continue;
      }

      const workerExists = await hasFile(resolvedWorker.path);
      if (!workerExists) {
        addIssue(issues, {
          code: 'missing-worker-bundle',
          message: missingWorkerBundleMessage(workerReference),
          path: resolvedWorker.path,
        });
      }

      if (workerExists) {
        const workerSource = await fs.readFile(resolvedWorker.path, 'utf-8');
        await verifyWorkerBundleReferences(
          issues,
          resolvedWorker,
          workerSource,
          {
            providedPackages: providedWorkerPackages,
            workerRoot: outputPlan.paths.workerBundle,
          },
        );
        if (
          resolvedWorker.kind === 'effect-bff' &&
          (workerSource.includes(';entityKind;') ||
            workerSource.includes(';entityKind,entityKind;'))
        ) {
          addIssue(issues, {
            code: 'invalid-worker-bundle',
            message:
              'Cloudflare Effect BFF worker bundle contains invalid Drizzle entityKind marker references.',
            path: resolvedWorker.path,
          });
        }
      }
    }
  }

  if (outputPackage !== undefined) {
    assertEqual(
      issues,
      outputPackage['type'],
      outputPlan.packages.output.type,
      {
        code: 'invalid-package',
        message: '.output/cloudflare/package.json must declare type module.',
        path: packagePath,
      },
    );
  }

  if (workerPackage !== undefined) {
    assertEqual(
      issues,
      workerPackage['type'],
      outputPlan.packages.worker.type,
      {
        code: 'invalid-package',
        message:
          '.output/cloudflare/worker/package.json must declare type commonjs.',
        path: workerPackagePath,
      },
    );
  }

  if (
    options.importWorker !== false &&
    (await hasFile(outputPlan.paths.workerEntry))
  ) {
    await verifyWorkerImport(issues, outputPlan.paths.workerEntry, manifest);
  }
}

export const assertCloudflareOutput = async (
  options: VerifyCloudflareOutputOptions,
) => {
  const result = await verifyCloudflareOutput(options);

  if (!result.ok) {
    throw new Error(
      [
        'Cloudflare output verification failed:',
        ...result.issues.map(
          issue =>
            `- ${issue.code}: ${issue.message}${issue.path !== undefined && issue.path.length > 0 ? ` (${issue.path})` : ''}`,
        ),
      ].join('\n'),
    );
  }
};
