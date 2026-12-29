import path from 'node:path';
import { fs as fse } from '@modern-js/utils';
import type { CloudflareWorkerArtifactConfig } from '../config';
import {
  CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  normalizeDeclaredPublicAssets,
  stageDeclaredPublicAssets,
} from '../deploy-output/public-assets';
import {
  RESERVED_ARTIFACT_DESTINATION_DIRECTORIES,
  RESERVED_ARTIFACT_DESTINATION_FILES,
  ROUTE_SPEC_OUTPUT,
} from './constants';
import type { CloudflareModernConfig } from './types';
import { normalizeRelativePath } from './utils';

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
  const [topLevelDestination = to] = to.split('/');
  const reservedDestination = RESERVED_ARTIFACT_DESTINATION_FILES.has(to)
    ? to
    : topLevelDestination;

  if (
    RESERVED_ARTIFACT_DESTINATION_FILES.has(to) ||
    RESERVED_ARTIFACT_DESTINATION_DIRECTORIES.has(topLevelDestination)
  ) {
    throw new Error(
      `deploy.worker.artifacts[${index}].to must not target generated Cloudflare output path ${JSON.stringify(
        reservedDestination,
      )}.`,
    );
  }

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

const COMPILED_SOURCE_MAP_PATTERN = /\.(?:[cm]?js|css)\.map(?:\.\w+)?$/u;
const SOURCE_MAP_CARRIER_PATTERN = /\.(?:[cm]?js|css|html?)$/u;
const SOURCE_MAP_REFERENCE_PATTERN = /[#@] sourceMappingURL=([^\n*<?]+)/gu;

/**
 * Keep hidden source maps, and their compressed copies, out of Worker Static
 * Assets. They stay in the build's dist directory for debugging.
 *
 * Production builds emit `hidden-source-map` by default, so nothing served
 * points at those maps. An app that publishes maps through `output.sourceMap`
 * gets a `sourceMappingURL` in its assets; maps referenced that way stay.
 */
export const removeHiddenSourceMaps = async (publicDirectory: string) => {
  const entries = await fse.readdir(publicDirectory, {
    recursive: true,
    withFileTypes: true,
  });
  const files = entries
    .filter(entry => !entry.isDirectory())
    .map(entry =>
      path
        .relative(publicDirectory, path.join(entry.parentPath, entry.name))
        .replace(/\\/gu, '/'),
    );
  const sourceMaps = files.filter(file =>
    COMPILED_SOURCE_MAP_PATTERN.test(file),
  );
  if (sourceMaps.length === 0) {
    return;
  }

  const referencedPaths = new Set<string>();
  const referencedUrls: string[] = [];
  for (const file of files) {
    if (!SOURCE_MAP_CARRIER_PATTERN.test(file)) {
      continue;
    }
    const content = await fse.readFile(
      path.join(publicDirectory, file),
      'utf8',
    );
    for (const [, match] of content.matchAll(SOURCE_MAP_REFERENCE_PATTERN)) {
      if (match === undefined) continue;
      const reference = match.trim();
      if (/^(?:https?:\/)?\//u.test(reference)) {
        // The public path prefix is unknown here, so match by suffix.
        referencedUrls.push(reference);
      } else {
        referencedPaths.add(
          path.posix.join(path.posix.dirname(file), reference),
        );
      }
    }
  }

  for (const file of sourceMaps) {
    const sourceMap = file.replace(/\.map\.\w+$/u, '.map');
    if (
      !referencedPaths.has(sourceMap) &&
      !referencedUrls.some(url => url.endsWith(`/${sourceMap}`))
    ) {
      await fse.remove(path.join(publicDirectory, file));
    }
  }
};

/**
 * Stage `deploy.worker.publicAssets` into Worker Static Assets.
 *
 * @returns the staged files relative to the Cloudflare output root.
 */
export const copyCloudflarePublicAssets = async (
  appDirectory: string,
  outputDirectory: string,
  publicAssets: ReturnType<typeof getCloudflarePublicAssets>,
) =>
  stageDeclaredPublicAssets({
    appDirectory,
    outputDirectory,
    assets: publicAssets,
    scope: CLOUDFLARE_PUBLIC_ASSET_SCOPE,
  });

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
