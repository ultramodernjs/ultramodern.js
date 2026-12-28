import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readScriptCoverage } from '../core/coverage-mutants.mjs';
import { realPath } from '../core/mutation-runtime.mjs';

/**
 * @typedef {(file: string) => boolean} FilePredicate
 * @typedef {{version: 3, sources: (string | null)[], mappings: string, sourcesContent?: (string | null)[] | null}} BundleMap
 */

/**
 * @param {unknown} map
 * @returns {map is BundleMap}
 */
function isBundleMap(map) {
  return (
    typeof map === 'object' &&
    map !== null &&
    'version' in map &&
    map.version === 3 &&
    'sources' in map &&
    Array.isArray(map.sources) &&
    map.sources.every(
      source => source === null || typeof source === 'string',
    ) &&
    'mappings' in map &&
    typeof map.mappings === 'string'
  );
}

/**
 * @param {string} file
 * @param {FilePredicate} insideWorkspace
 */
function readBundle(file, insideWorkspace) {
  try {
    const text = readFileSync(file, 'utf8');
    let ref;
    for (const match of text.matchAll(
      /^\/\/[#@]\s*sourceMappingURL=([^\s]+)\s*$/gm,
    ))
      ref = match[1];
    let json;
    let mapPath = file;
    if (ref !== undefined && ref.startsWith('data:')) {
      const inline = /^data:application\/json(?:;[^;,]+)*;base64,(.+)$/i.exec(
        ref,
      );
      if (inline?.[1] === undefined) return;
      json = Buffer.from(inline[1], 'base64').toString('utf8');
    } else {
      const url =
        ref !== undefined
          ? new URL(ref, pathToFileURL(file))
          : pathToFileURL(`${file}.map`);
      if (url.protocol !== 'file:') return;
      mapPath = realPath(fileURLToPath(url));
      if (!insideWorkspace(mapPath)) return;
      json = readFileSync(mapPath, 'utf8');
    }
    const map = JSON.parse(json);
    if (isBundleMap(map)) return { text, map, mapPath };
    return undefined;
  } catch (error) {
    // Generated scripts can be ephemeral or have missing/invalid map comments.
    if (
      error instanceof SyntaxError ||
      error instanceof URIError ||
      (typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        typeof error.code === 'string' &&
        (error.code.startsWith('ERR_INVALID_') ||
          ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)))
    )
      return;
    throw error;
  }
}

/**
 * @param {string} dir
 * @param {{app: string, testRoot: string}} workspace
 * @param {FilePredicate} inScope
 */
export function collectBundled(dir, { app, testRoot }, inScope) {
  const roots = [app, testRoot].map(root => realPath(root) + path.sep);
  /** @type {FilePredicate} */
  const insideWorkspace = file =>
    roots.some(root => file.startsWith(root)) &&
    !file.split(path.sep).includes('node_modules');
  /** @type {Map<string, ReturnType<typeof readBundle>>} */
  const bundles = new Map();
  const entries = [];
  /** @type {Iterable<import('node:inspector').Profiler.ScriptCoverage>} */
  const scripts = readScriptCoverage(dir);
  for (const rawScriptCoverage of scripts) {
    if (!rawScriptCoverage.url.startsWith('file:')) continue;
    const file = realPath(fileURLToPath(rawScriptCoverage.url));
    if (!insideWorkspace(file) || inScope(file)) continue;
    if (!bundles.has(file))
      bundles.set(file, readBundle(file, insideWorkspace));
    const bundle = bundles.get(file);
    if (bundle !== undefined) entries.push({ ...bundle, rawScriptCoverage });
  }
  return entries;
}
