import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isRecord } from '../cloudflare/utils';

export const readJson = async (filePath: string): Promise<unknown> => {
  if (!(await fs.lstat(filePath)).isFile())
    throw new Error(
      `[ultramodern-release-envelope] Expected a regular file at ${filePath}.`,
    );
  return JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown;
};

export const fileDigest = async (root: string, logicalPath: string) => {
  const bytes = await fs.readFile(path.join(root, logicalPath));
  return {
    byteLength: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
};

export const isFilesystemPathInside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
};

export const isMissingPathError = (error: unknown) =>
  isRecord(error) && error['code'] === 'ENOENT';

export async function pathPresent(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

export const collectFiles = async (root: string): Promise<string[]> => {
  const resolvedRoot = path.resolve(root);
  if (!(await fs.lstat(resolvedRoot)).isDirectory())
    throw new Error(
      '[ultramodern-release-envelope] Expected a real artifact root.',
    );
  const realRoot = await fs.realpath(resolvedRoot);

  const collectDirectory = async (
    relativeDirectory: string,
  ): Promise<string[]> => {
    const directory = path.join(
      resolvedRoot,
      ...relativeDirectory.split('/').filter(Boolean),
    );
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const logicalPath = path.posix.join(relativeDirectory, entry.name);
      if (logicalPath === 'release' || logicalPath.startsWith('release/')) {
        continue;
      }
      if (entry.isDirectory()) {
        files.push(...(await collectDirectory(logicalPath)));
        continue;
      }
      if (entry.isFile()) {
        files.push(logicalPath);
        continue;
      }
      // Package aliases are part of the Node deployment. A link is never
      // evidence for a public asset, compiled surface or private input.
      if (!entry.isSymbolicLink() || !logicalPath.startsWith('node_modules/')) {
        throw new Error(
          `[ultramodern-release-envelope] Expected a regular file, not a symbolic link or special file: ${logicalPath}.`,
        );
      }

      const lexicalPath = path.join(resolvedRoot, ...logicalPath.split('/'));
      let realPath: string;
      try {
        realPath = await fs.realpath(lexicalPath);
      } catch {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} cannot be resolved.`,
        );
      }
      if (!isFilesystemPathInside(realRoot, realPath)) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} resolves outside artifactRoot.`,
        );
      }
      const targetStat = await fs.stat(realPath);
      if (!targetStat.isFile() && !targetStat.isDirectory()) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} must resolve to a file or directory.`,
        );
      }
      const targetLogicalPath = path
        .relative(realRoot, realPath)
        .split(path.sep)
        .join('/');
      if (
        targetLogicalPath === 'release' ||
        targetLogicalPath.startsWith('release/')
      ) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} targets private release metadata.`,
        );
      }
      if (
        targetStat.isDirectory() &&
        isFilesystemPathInside(
          realPath,
          await fs.realpath(path.dirname(lexicalPath)),
        )
      ) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} targets an ancestor directory.`,
        );
      }
      files.push(logicalPath);
    }
    return files;
  };

  return (await collectDirectory('')).sort();
};
