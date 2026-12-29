import path from 'node:path';
import {
  ROUTE_SPEC_OUTPUT,
  SERVER_OUTPUT_DIRECTORY,
} from './cloudflare/constants';
import type { CloudflarePublicationMode } from './cloudflare/mode';
import {
  CLOUDFLARE_ASSETS_BINDING,
  CLOUDFLARE_OUTPUT_PACKAGE_FILE,
  CLOUDFLARE_OUTPUT_PACKAGE_TYPE,
  CLOUDFLARE_PUBLIC_ASSETS_DIRECTORY,
  CLOUDFLARE_REQUIRED_COMPATIBILITY_FLAGS,
  CLOUDFLARE_WORKER_BUNDLE_DIRECTORY,
  CLOUDFLARE_WORKER_ENTRY,
  CLOUDFLARE_WORKER_MANIFEST,
  CLOUDFLARE_WORKER_PACKAGE_FILE,
  CLOUDFLARE_WORKER_PACKAGE_TYPE,
  CLOUDFLARE_WRANGLER_CONFIG_FILE,
} from './cloudflare-output-contract';

export type CloudflareOutputPlan = ReturnType<
  typeof createCloudflareOutputPlan
>;

export function createCloudflareOutputPlan(
  outputDirectory: string,
  mode: CloudflarePublicationMode = 'worker',
) {
  const common = {
    outputDirectory,
    publicLeakDirectories: [
      SERVER_OUTPUT_DIRECTORY,
      CLOUDFLARE_WORKER_BUNDLE_DIRECTORY,
    ],
  };
  const paths = {
    wranglerConfig: path.join(outputDirectory, CLOUDFLARE_WRANGLER_CONFIG_FILE),
    publicAssets: path.join(
      outputDirectory,
      CLOUDFLARE_PUBLIC_ASSETS_DIRECTORY,
    ),
  };
  if (mode === 'assets-only') {
    return {
      ...common,
      mode,
      requiredFiles: [CLOUDFLARE_WRANGLER_CONFIG_FILE, ROUTE_SPEC_OUTPUT],
      paths,
    } as const;
  }
  return {
    ...common,
    mode,
    requiredFiles: [
      CLOUDFLARE_WORKER_ENTRY,
      CLOUDFLARE_WORKER_MANIFEST,
      CLOUDFLARE_WRANGLER_CONFIG_FILE,
      CLOUDFLARE_OUTPUT_PACKAGE_FILE,
    ],
    paths: {
      ...paths,
      workerEntry: path.join(outputDirectory, CLOUDFLARE_WORKER_ENTRY),
      workerManifest: path.join(outputDirectory, CLOUDFLARE_WORKER_MANIFEST),
      outputPackage: path.join(outputDirectory, CLOUDFLARE_OUTPUT_PACKAGE_FILE),
      workerPackage: path.join(outputDirectory, CLOUDFLARE_WORKER_PACKAGE_FILE),
      workerBundle: path.join(
        outputDirectory,
        CLOUDFLARE_WORKER_BUNDLE_DIRECTORY,
      ),
    },
    packages: {
      output: { type: CLOUDFLARE_OUTPUT_PACKAGE_TYPE },
      worker: { type: CLOUDFLARE_WORKER_PACKAGE_TYPE },
    },
    wrangler: {
      main: CLOUDFLARE_WORKER_ENTRY,
      assets: {
        binding: CLOUDFLARE_ASSETS_BINDING,
        directory: `./${CLOUDFLARE_PUBLIC_ASSETS_DIRECTORY}`,
        run_worker_first: true,
      },
      requiredCompatibilityFlags: CLOUDFLARE_REQUIRED_COMPATIBILITY_FLAGS,
    },
  } as const;
}
