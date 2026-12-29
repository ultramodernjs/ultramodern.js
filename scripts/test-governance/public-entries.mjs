import { posix } from 'node:path';
import { workspacePatterns } from '../check-dependencies/workspace.mjs';

const sourceExtensions = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.cts',
  '.mjs',
  '.cjs',
  '.d.ts',
];
const moduleExtension = /(?:\.d)?\.[cm]?[jt]sx?$/;

/**
 * @param {string} path
 * @param {ReadonlySet<string>} files
 */
function sourceFile(path, files) {
  if (files.has(path)) return path;
  // Emitted JS specifiers can refer to TypeScript without a build.
  const stem = path.replace(moduleExtension, '');
  for (const candidate of [stem, posix.join(stem, 'index')]) {
    for (const extension of sourceExtensions) {
      if (files.has(candidate + extension)) return candidate + extension;
    }
  }
  return path;
}

/**
 * @param {string} target
 */
function sourceTarget(target) {
  const path = target.replace(/^\.\//, '');
  if (/^src(?:\/|$)/.test(path)) return path;
  if (path.startsWith('dist/'))
    return path
      .replace(/^dist\/(?:(?:cjs|esm|esm-node|types)\/)?/, 'src/')
      .replace(moduleExtension, '');
  return undefined;
}

// Node substitutes the same subpath into every "*" in an export target.
/**
 * @param {string} target
 */
function exportPattern(target) {
  const parts = target
    .split('*')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts[0]}(.+)${parts.slice(1).join('\\1')}$`);
}

/**
 * @param {string} root
 * @param {{main?: unknown, exports?: unknown}} manifest
 * @param {ReadonlySet<string>} files
 */
function publicEntries(root, manifest, files) {
  /** @type {Set<string>} */
  const entries = new Set();
  const exports = manifest.exports;
  const subpaths =
    exports !== null &&
    typeof exports === 'object' &&
    Object.keys(exports).some(key => key.startsWith('.'))
      ? exports
      : { '.': exports };
  // Exact keys override patterns, then the longest prefix and suffix win.
  const patterns = Object.keys(subpaths)
    .filter(key => key.includes('*'))
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
    .map(key => ({ key, regex: exportPattern(key) }));

  /**
   * @param {unknown} target
   * @param {string} key
   */
  function collect(target, key) {
    if (target !== null && typeof target === 'object') {
      Object.values(target).forEach(value => collect(value, key));
      return;
    }
    if (typeof target !== 'string') return;
    const mapped = sourceTarget(target);
    if (mapped === undefined || mapped === '') return;
    const path = posix.join(root, mapped);
    if (!path.includes('*')) {
      entries.add(sourceFile(path, files));
      return;
    }
    const regex = exportPattern(path);
    const compiledModule =
      /^\.?\/?dist\//.test(target) && moduleExtension.test(target);
    for (const file of files) {
      if (compiledModule && !moduleExtension.test(file)) continue;
      const candidate = compiledModule
        ? file.replace(moduleExtension, '')
        : file;
      const match = regex.exec(candidate);
      if (match === null) continue;
      const capture = match[1];
      if (capture === undefined) throw new Error(`Missing wildcard for ${key}`);
      const subpath = key.replace('*', () => capture);
      if (
        !Object.hasOwn(subpaths, subpath) &&
        patterns.find(pattern => pattern.regex.test(subpath))?.key === key
      )
        entries.add(file);
    }
  }
  collect(manifest.main, '.');
  for (const [key, target] of Object.entries(subpaths)) collect(target, key);
  return entries;
}

// Git paths use forward slashes in every mode, including on Windows.
/**
 * @param {ReadonlySet<string>} files
 * @param {string[]} tests
 * @param {(paths: string[]) => string[] | Promise<string[]>} readFiles
 */
export async function packageImportCheck(files, tests, readFiles) {
  const [workspace] = await readFiles(['pnpm-workspace.yaml']);
  if (workspace === undefined) throw new Error('Missing pnpm-workspace.yaml');
  /** @type {string[]} */
  const patterns = workspacePatterns(workspace);
  const included = patterns.filter(pattern => !pattern.startsWith('!'));
  const excluded = patterns
    .filter(pattern => pattern.startsWith('!'))
    .map(pattern => pattern.slice(1));
  const roots = [...files]
    .filter(path => path.endsWith('/package.json'))
    .map(path => posix.dirname(path))
    .filter(
      root =>
        included.some(pattern => posix.matchesGlob(root, pattern)) &&
        !excluded.some(pattern => posix.matchesGlob(root, pattern)),
    )
    .sort((a, b) => b.length - a.length);
  /** @param {string} path */
  const owner = path => roots.find(root => path.startsWith(root + '/'));
  const owners = [
    ...new Set(
      tests
        .map(owner)
        .filter(root => root !== undefined)
        .filter(Boolean),
    ),
  ];
  const manifests = await readFiles(
    owners.map(root => posix.join(root, 'package.json')),
  );
  const entriesByRoot = new Map(
    owners.map((root, i) => {
      const manifest = manifests[i];
      if (manifest === undefined)
        throw new Error(`Missing ${root}/package.json`);
      return [root, publicEntries(root, JSON.parse(manifest), files)];
    }),
  );
  /** @param {string} testPath */
  return function checkPackage(testPath) {
    const root = owner(testPath);
    if (root === undefined || root === '') return;
    const entries = entriesByRoot.get(root);
    const testDirectory = posix
      .relative(root, testPath)
      .match(/^(?:.*?\/)?(?:tests|__tests__)(?=\/)/)?.[0];
    /** @param {string} specifier */
    return function isInternalImport(specifier) {
      if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return false;
      const path = posix
        .join(posix.dirname(testPath), specifier)
        .replace(/\/$/, '');
      const sourceRoot = roots.find(
        root => path === root + '/src' || path.startsWith(root + '/src/'),
      );
      if (sourceRoot === undefined || sourceRoot === '') return false;
      if (sourceRoot !== root) return true;
      if (
        Boolean(testDirectory) &&
        `${path}/`.startsWith(`${root}/${testDirectory}/`)
      )
        return false;
      if (entries === undefined)
        throw new Error(`Missing public entries for ${root}`);
      return !entries.has(sourceFile(path, files));
    };
  };
}
