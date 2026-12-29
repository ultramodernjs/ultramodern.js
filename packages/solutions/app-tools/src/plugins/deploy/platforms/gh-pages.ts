import type { ServerRoute } from '@modern-js/types';
import { fs, logger } from '@modern-js/utils';
import path from 'path';
import type { CreateStagedPreset } from './platform';

async function reorganizeHtmlFiles(
  routes: ServerRoute[],
  baseDir: string,
  baseUrl = '/',
) {
  if (!Array.isArray(routes)) {
    throw new Error('Invalid server routes');
  }

  const baseUrlRegexp = new RegExp(`^${baseUrl}\\/?`);

  const collectedEntryPaths = new Set<string>();

  for (const route of routes) {
    const { urlPath, entryPath } = route;

    if (entryPath === '') {
      logger.warn(`Route ${urlPath} does not specify entryPath, skipping`);
      continue;
    }

    if (collectedEntryPaths.has(entryPath)) {
      continue;
    }

    collectedEntryPaths.add(entryPath);

    const sourceHtmlPath = path.join(baseDir, entryPath);
    const targetDir = urlPath.replace(baseUrlRegexp, '');
    const targetHtmlPath = path.join(baseDir, targetDir, 'index.html');

    if (
      !sourceHtmlPath.startsWith(`${baseDir}${path.sep}`) ||
      !targetHtmlPath.startsWith(`${baseDir}${path.sep}`)
    ) {
      throw new Error(`Route ${urlPath} escapes the ghPages output.`);
    }
    if (sourceHtmlPath !== targetHtmlPath) {
      await fs.move(sourceHtmlPath, targetHtmlPath);
    } else {
      await fs.access(sourceHtmlPath);
    }
  }
}

export const createGhPagesPreset: CreateStagedPreset = ({
  appContext,
  modernConfig,
  outputDirectory,
}) => {
  const { serverRoutes, distDirectory } = appContext;

  const {
    server: { baseUrl },
  } = modernConfig;

  return {
    name: 'gh-pages',
    async writeOutput() {
      await fs.copy(distDirectory, outputDirectory);
    },
    async end() {
      await reorganizeHtmlFiles(
        serverRoutes,
        outputDirectory,
        Array.isArray(baseUrl) ? baseUrl[0] : baseUrl,
      );
    },
  };
};
