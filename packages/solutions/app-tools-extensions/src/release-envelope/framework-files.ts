import { fs, upath } from '@modern-js/utils';
import { isRecord } from '../cloudflare/utils';
import { sha256 } from './canonical';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

export const readJson = (filePath: string): Promise<unknown> =>
  fs.promises
    .lstat(filePath)
    .then(stat => {
      if (!stat.isFile())
        throw new Error(
          `[ultramodern-release-envelope] Expected a regular file at ${filePath}.`,
        );
      return fs.promises.readFile(filePath, 'utf8');
    })
    .then(text => JSON.parse(text) as unknown);

export const fileDigest = (root: string, logicalPath: string) =>
  fs.promises.readFile(path.join(root, logicalPath)).then(bytes => ({
    byteLength: bytes.byteLength,
    sha256: sha256(bytes),
  }));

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

export const pathPresent = (file: string): Promise<boolean> =>
  fs.promises.lstat(file).then(
    () => true,
    error => {
      if (isMissingPathError(error)) return false;
      throw error;
    },
  );

// Package aliases belong to Node deployment only. They must not be used as
// evidence for a public asset, compiled surface or private input.
function verifyPackageLink(realRoot: string, logicalPath: string) {
  const lexicalPath = path.join(realRoot, logicalPath);
  return fs.promises
    .realpath(lexicalPath)
    .catch(() => {
      throw new Error(
        `[ultramodern-release-envelope] symbolic link ${logicalPath} cannot be resolved.`,
      );
    })
    .then(realPath => {
      if (!isFilesystemPathInside(realRoot, realPath)) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} resolves outside artifactRoot.`,
        );
      }
      if (isFilesystemPathInside(path.join(realRoot, 'release'), realPath)) {
        throw new Error(
          `[ultramodern-release-envelope] symbolic link ${logicalPath} targets private release metadata.`,
        );
      }
      return fs.promises.stat(realPath).then(stat => {
        if (!stat.isFile() && !stat.isDirectory()) {
          throw new Error(
            `[ultramodern-release-envelope] symbolic link ${logicalPath} must resolve to a file or directory.`,
          );
        }
        if (
          stat.isDirectory() &&
          isFilesystemPathInside(realPath, path.dirname(lexicalPath))
        ) {
          throw new Error(
            `[ultramodern-release-envelope] symbolic link ${logicalPath} targets an ancestor directory.`,
          );
        }
      });
    });
}

export function collectFiles(root: string): Promise<string[]> {
  const resolvedRoot = path.resolve(root);
  const files: string[] = [];
  const links: string[] = [];
  // Walk only real directories, excluding the release metadata subtree. Never
  // follow a link when collecting; validate package links against the real root.
  const directories = new Set(['']);
  const visit = (relative: string) =>
    fs.promises
      .readdir(path.join(resolvedRoot, relative), { withFileTypes: true })
      .then(entries => {
        for (const entry of entries) {
          const logicalPath = path.posix.join(relative, entry.name);
          if (logicalPath === 'release') continue;
          if (entry.isDirectory()) {
            directories.add(logicalPath);
            continue;
          }
          if (
            entry.isSymbolicLink() &&
            logicalPath.startsWith('node_modules/')
          ) {
            links.push(logicalPath);
          } else if (!entry.isFile()) {
            throw new Error(
              `[ultramodern-release-envelope] Expected a regular file, not a symbolic link or special file: ${logicalPath}.`,
            );
          }
          files.push(logicalPath);
        }
      });
  return fs.promises
    .lstat(resolvedRoot)
    .then(stat => {
      if (!stat.isDirectory())
        throw new Error(
          '[ultramodern-release-envelope] Expected a real artifact root.',
        );
      return fs.promises.realpath(resolvedRoot);
    })
    .then(realRoot =>
      Array.fromAsync(directories, visit).then(() =>
        Array.fromAsync(links, file => verifyPackageLink(realRoot, file)),
      ),
    )
    .then(() => files.sort());
}
