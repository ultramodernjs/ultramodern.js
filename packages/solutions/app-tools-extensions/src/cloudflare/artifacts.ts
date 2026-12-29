import path from 'node:path';
import { fs as fse } from '@modern-js/utils';
import type { CloudflareWorkerArtifactConfig } from '../config';
import {
  CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  normalizeDeclaredPublicAssets,
} from '../deploy-output/public-assets';
import {
  RESERVED_ARTIFACT_DESTINATION_DIRECTORIES,
  RESERVED_ARTIFACT_DESTINATION_FILES,
  ROUTE_SPEC_OUTPUT,
} from './constants';
import type { CloudflareModernConfig } from './types';
import { normalizeRelativePath } from './utils';

function validateProviderDestination(destination: string, label: string) {
  const [root = ''] = path.posix
    .normalize(destination)
    .toLowerCase()
    .split('/');
  if (
    RESERVED_ARTIFACT_DESTINATION_FILES.has(root) ||
    RESERVED_ARTIFACT_DESTINATION_DIRECTORIES.has(root)
  ) {
    throw new Error(
      `${label} must not target generated Cloudflare output path ${JSON.stringify(root)}.`,
    );
  }
}

const normalizeCloudflareArtifact = (
  artifact: CloudflareWorkerArtifactConfig,
  index: number,
) => {
  const from = normalizeRelativePath(
    artifact.from,
    `deploy.worker.artifacts[${index}].from`,
    'app root',
  );
  const to = normalizeRelativePath(
    artifact.to,
    `deploy.worker.artifacts[${index}].to`,
    'Cloudflare output',
  );
  validateProviderDestination(to, `deploy.worker.artifacts[${index}].to`);

  return {
    from,
    to,
    index,
  };
};

export const getCloudflareArtifacts = (modernConfig: CloudflareModernConfig) =>
  (modernConfig.deploy?.worker?.artifacts ?? []).map(
    normalizeCloudflareArtifact,
  );

export const getCloudflarePublicAssets = (
  modernConfig: CloudflareModernConfig,
) =>
  normalizeDeclaredPublicAssets(
    modernConfig.deploy?.worker?.publicAssets,
    CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  );

export const copyCloudflareArtifacts = async (
  appDirectory: string,
  outputDirectory: string,
  artifacts: ReturnType<typeof getCloudflareArtifacts>,
) => {
  for (const artifact of artifacts) {
    const sourcePath = path.join(appDirectory, artifact.from);

    if (!(await fse.pathExists(sourcePath))) {
      throw new Error(
        `deploy.worker.artifacts[${artifact.index}].from does not exist: ${artifact.from}`,
      );
    }

    await fse.copy(sourcePath, path.join(outputDirectory, artifact.to));
  }
};

export const copyCloudflareD1Migrations = async (
  appDirectory: string,
  outputDirectory: string,
  modernConfig: CloudflareModernConfig,
) => {
  for (const [index, database] of (
    modernConfig.deploy?.worker?.d1Databases ?? []
  ).entries()) {
    if (database.migrationsDir === undefined || database.migrationsDir === '') {
      continue;
    }

    const migrationsDir = normalizeRelativePath(
      database.migrationsDir,
      `deploy.worker.d1Databases[${index}].migrationsDir`,
      'app root',
    );
    validateProviderDestination(
      migrationsDir,
      `deploy.worker.d1Databases[${index}].migrationsDir`,
    );
    const sourcePath = path.join(appDirectory, migrationsDir);

    if (!(await fse.pathExists(sourcePath))) {
      throw new Error(
        `deploy.worker.d1Databases[${index}].migrationsDir does not exist: ${migrationsDir}`,
      );
    }

    await fse.copy(sourcePath, path.join(outputDirectory, migrationsDir));
  }
};

export const readRouteSpec = async (outputDirectory: string) => {
  const routeSpecPath = path.join(outputDirectory, ROUTE_SPEC_OUTPUT);

  if (!(await fse.pathExists(routeSpecPath))) {
    return { routes: [] };
  }

  const routeSpec = await fse.readJSON(routeSpecPath);

  return {
    ...routeSpec,
    routes: Array.isArray(routeSpec.routes) ? routeSpec.routes : [],
  };
};
