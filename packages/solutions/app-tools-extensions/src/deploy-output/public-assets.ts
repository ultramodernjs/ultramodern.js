import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeRelativePath } from '../cloudflare/utils';

/**
 * Deploy output directory that receives declared public assets on every
 * target: Cloudflare Worker Static Assets and the Node deploy output.
 */
export const DECLARED_PUBLIC_ASSET_DIRECTORY = 'public';

export interface DeclaredPublicAssetConfig {
  from: string;
  to: string;
}

export interface DeclaredPublicAssetScope {
  /** Config path used in errors, for example `deploy.node.publicAssets`. */
  label: string;
  /** Output described in destination errors. */
  output: string;
}

export interface DeclaredPublicAsset {
  from: string;
  to: string;
  index: number;
}

export const CLOUDFLARE_PUBLIC_ASSET_SCOPE: DeclaredPublicAssetScope = {
  label: 'deploy.worker.publicAssets',
  output: 'Cloudflare public output',
};

export const NODE_PUBLIC_ASSET_SCOPE: DeclaredPublicAssetScope = {
  label: 'deploy.node.publicAssets',
  output: 'Node public output',
};

export const normalizeDeclaredPublicAssets = (
  assets: readonly DeclaredPublicAssetConfig[] | undefined,
  scope: DeclaredPublicAssetScope,
): DeclaredPublicAsset[] =>
  (assets ?? []).map((asset, index) => ({
    from: normalizeRelativePath(
      asset?.from,
      `${scope.label}[${index}].from`,
      'app root',
    ),
    to: normalizeRelativePath(
      asset?.to,
      `${scope.label}[${index}].to`,
      scope.output,
      { allowRoot: true },
    ),
    index,
  }));

export interface DeclaredPublicAssetFile {
  /** Source relative to the application, not the generated output. */
  sourcePath: string;
  /** Destination relative to the deploy output root, POSIX separators. */
  logicalPath: string;
}

const isMissingPathError = (error: unknown) =>
  error instanceof Error &&
  'code' in error &&
  (error as NodeJS.ErrnoException).code === 'ENOENT';

const pathInfo = (filePath: string) =>
  fs.lstat(filePath).catch((error: unknown) => {
    if (isMissingPathError(error)) return undefined;
    throw error;
  });

export const listDeclaredPublicAssetFiles = (
  appDirectory: string,
  assets: readonly DeclaredPublicAsset[],
  scope: DeclaredPublicAssetScope,
): Promise<DeclaredPublicAssetFile[]> => {
  const files: DeclaredPublicAssetFile[] = [];
  const owners = new Map<string, number>();
  const add = (index: number, logicalPath: string, sourcePath: string) => {
    const owner = owners.get(logicalPath);
    if (owner !== undefined) {
      throw new Error(
        `${scope.label}[${index}] and ${scope.label}[${owner}] both stage ${JSON.stringify(logicalPath)}.`,
      );
    }
    owners.set(logicalPath, index);
    files.push({
      sourcePath: path.relative(appDirectory, sourcePath).replace(/\\/gu, '/'),
      logicalPath,
    });
  };
  const visit = async (
    asset: DeclaredPublicAsset,
    sourcePath: string,
    destination: string,
  ): Promise<void> => {
    const stat = await fs.lstat(sourcePath);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `${scope.label}[${asset.index}].from must not contain symbolic links: ${path
          .relative(appDirectory, sourcePath)
          .replace(/\\/gu, '/')}`,
      );
    }
    if (stat.isFile()) {
      if (destination === DECLARED_PUBLIC_ASSET_DIRECTORY) {
        throw new Error(
          `${scope.label}[${asset.index}].to must name a file when ${scope.label}[${asset.index}].from is a file.`,
        );
      }
      add(asset.index, destination, sourcePath);
      return;
    }
    if (!stat.isDirectory()) {
      throw new Error(
        `${scope.label}[${asset.index}].from must contain only files and directories: ${path
          .relative(appDirectory, sourcePath)
          .replace(/\\/gu, '/')}`,
      );
    }
    const entries = (await fs.readdir(sourcePath)).sort();
    for (const entry of entries) {
      await visit(
        asset,
        path.join(sourcePath, entry),
        path.posix.join(destination, entry),
      );
    }
  };

  return Array.fromAsync(assets, asset => {
    const sourcePath = path.join(appDirectory, asset.from);
    const parents = asset.from.split('/').slice(0, -1);
    let parent = appDirectory;
    return Array.fromAsync(parents, component => {
      parent = path.join(parent, component);
      return pathInfo(parent).then(stat => {
        if (stat?.isSymbolicLink() === true) {
          throw new Error(
            `${scope.label}[${asset.index}].from must not contain symbolic links: ${asset.from}`,
          );
        }
      });
    })
      .then(() => pathInfo(sourcePath))
      .then(stat => {
        if (stat === undefined)
          throw new Error(
            `${scope.label}[${asset.index}].from does not exist: ${asset.from}`,
          );
        return visit(
          asset,
          sourcePath,
          path.posix.join(DECLARED_PUBLIC_ASSET_DIRECTORY, asset.to),
        );
      });
  }).then(() => files);
};

/**
 * Resolve the files declared public assets add to a deploy output that was
 * copied from `generatedRoot`, relative to the deploy output root. Declared
 * files that replace a generated file are not part of the result, matching
 * {@link stageDeclaredPublicAssets}.
 */
export const resolveAddedDeclaredPublicAssetPaths = async ({
  appDirectory,
  assets,
  generatedRoot,
  scope,
}: {
  appDirectory: string;
  assets: readonly DeclaredPublicAsset[];
  generatedRoot: string;
  scope: DeclaredPublicAssetScope;
}): Promise<string[]> => {
  const added: string[] = [];
  for (const file of await listDeclaredPublicAssetFiles(
    appDirectory,
    assets,
    scope,
  )) {
    if (
      (await pathInfo(path.join(generatedRoot, file.logicalPath))) === undefined
    ) {
      added.push(file.logicalPath);
    }
  }
  return added.sort();
};

/**
 * Copy declared public assets into the deploy output after the framework has
 * staged its own public files.
 *
 * A declared file may replace a generated public file, such as an app-owned
 * `robots.txt`; the replaced file keeps its generated release classification.
 *
 * @returns the files the declarations added, relative to the deploy output
 * root. The release envelope records these as declared public assets.
 */
export const stageDeclaredPublicAssets = async ({
  appDirectory,
  outputDirectory,
  assets,
  scope,
}: {
  appDirectory: string;
  outputDirectory: string;
  assets: readonly DeclaredPublicAsset[];
  scope: DeclaredPublicAssetScope;
}): Promise<string[]> => {
  const files = await listDeclaredPublicAssetFiles(appDirectory, assets, scope);
  const added: string[] = [];
  for (const file of files) {
    const destination = path.join(outputDirectory, file.logicalPath);
    const replacesGeneratedFile = await pathInfo(destination);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join(appDirectory, file.sourcePath), destination);
    if (replacesGeneratedFile === undefined) {
      added.push(file.logicalPath);
    }
  }
  return added.sort();
};
