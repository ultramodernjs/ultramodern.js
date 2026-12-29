import { glob, readFile } from 'node:fs/promises';
import { matchesGlob, resolve } from 'node:path';
import { parse } from 'yaml';

/**
 * @typedef {string | null | undefined | ExportTarget[] | { [condition: string]: ExportTarget }} ExportTarget
 * @typedef {{ exports?: ExportTarget, types?: string }} PackageEntries
 * @typedef {Record<string, string>} Dependencies
 * @typedef {PackageEntries & {
 *   name: string, private?: boolean, publishConfig?: PackageEntries,
 *   main?: string, bin?: string | Record<string, string>,
 *   dependencies?: Dependencies, devDependencies?: Dependencies,
 *   peerDependencies?: Dependencies, optionalDependencies?: Dependencies
 * }} Manifest
 * @typedef {{ path: string, directory: string, manifest: Manifest }} WorkspacePackage
 */

export const generatedDirectory =
  /(?:^|\/)(?:node_modules|compiled|dist|fixtures|__fixtures__|templates?|__tests__|tests)(?:\/|$)/;

// Keep the Git and working-tree scans on the same package boundary. In
// particular, don't walk the fork's integration workspaces or build outputs.
/**
 * @param {string} source
 * @returns {(path: string) => boolean}
 */
export function packageMatcher(source) {
  /** @type {unknown} */
  const patterns = parse(source)?.packages;
  if (!Array.isArray(patterns) || !patterns.every(p => typeof p === 'string'))
    throw new Error('pnpm-workspace.yaml must contain a packages array');
  const include = patterns.filter(p => !p.startsWith('!'));
  const exclude = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1));
  return path =>
    path.startsWith('packages/') &&
    !generatedDirectory.test(path) &&
    include.some(p => matchesGlob(path, p)) &&
    !exclude.some(p => matchesGlob(path, p));
}

/** @param {string} root */
export async function readWorkspace(root) {
  const matches = packageMatcher(
    await readFile(resolve(root, 'pnpm-workspace.yaml'), 'utf8'),
  );
  /** @type {WorkspacePackage[]} */
  const packages = [];
  for await (const file of glob('packages/**/package.json', {
    cwd: root,
    exclude: path => generatedDirectory.test(path),
  })) {
    const path = file.replaceAll('\\', '/').slice(0, -'/package.json'.length);
    if (!matches(path)) continue;
    const manifest = JSON.parse(await readFile(resolve(root, file), 'utf8'));
    packages.push({ path, directory: resolve(root, path), manifest });
  }
  return packages.sort((a, b) => a.path.localeCompare(b.path));
}
