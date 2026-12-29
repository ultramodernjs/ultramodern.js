import { globSync } from 'node:fs';
import { resolve } from 'node:path';

/** @import { ExportTarget } from './workspace.mjs' */

/**
 * @param {ExportTarget} value
 * @param {(target: string) => string | undefined} visit
 * @returns {ExportTarget}
 */
function mapTargets(value, visit) {
  if (typeof value === 'string') return visit(value);
  if (Array.isArray(value)) return value.map(v => mapTargets(v, visit));
  if (value == null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, mapTargets(v, visit)]),
  );
}

// A Node subpath star also matches nested files. Take the union of conditions
// so a missing declaration or runtime counterpart remains visible. Exact keys
// (including null exclusions) override patterns, e.g. release-envelope/contract.
/**
 * @param {Record<string, ExportTarget>} paths
 * @param {string} directory
 * @param {Pick<import('./history.mjs').Tree, 'files'> | null} [tree]
 * @param {boolean} [fromSource]
 */
export function expandPatterns(paths, directory, tree, fromSource = false) {
  const expanded = { ...paths };
  for (const [key, value] of Object.entries(paths)) {
    if (!key.includes('*')) continue;
    /** @type {Set<string>} */
    const names = new Set();
    mapTargets(value, target => {
      if (!target.includes('*')) return;
      if (fromSource) {
        if (target.startsWith('./dist/') && !target.startsWith('./dist/types/'))
          return;
        target = target
          .replace(/^\.\/dist\/types\//, './src/')
          .replace(/\.d\.([cm]?ts)$/, '.$1');
      }
      const [prefix, suffix] = target.split('*');
      if (prefix === undefined || suffix === undefined) return;
      if (!prefix.startsWith('./') || prefix.includes('..')) return;
      const start =
        resolve(directory, prefix) + (prefix.endsWith('/') ? '/' : '');
      const files =
        tree != null
          ? tree.files.keys()
          : globSync(`${prefix}**/*${suffix}`, { cwd: directory }).map(file =>
              resolve(directory, file),
            );
      for (const file of files) {
        if (file.startsWith(start) && file.endsWith(suffix)) {
          const name = file.slice(start.length, file.length - suffix.length);
          if (name !== '') names.add(name);
        }
      }
      return undefined;
    });
    // A fixed target may service infinitely many aliases. Leave it intact,
    // and keep unmatched patterns visible as missing targets, not empty checks.
    if (names.size === 0) continue;
    delete expanded[key];
    for (const name of names) {
      const path = key.replace('*', () => name);
      if (!Object.hasOwn(paths, path))
        expanded[path] = mapTargets(value, target =>
          target.replaceAll('*', () => name),
        );
    }
  }
  return expanded;
}
