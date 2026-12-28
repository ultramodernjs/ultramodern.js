import { extname, resolve } from 'node:path';
import { ts } from '../prebundle/ultramodern/api-compiler.mjs';
import { revision } from './history.mjs';
import { expandPatterns } from './patterns.mjs';
import { sorted, walk } from './symbols.mjs';
import { generatedDirectory, readWorkspace } from './workspace.mjs';

/** @import { Entry, Paths, Snapshot, Variants } from './diff.mjs' */
/** @import { Tree } from './history.mjs' */
/** @import { ExportTarget, PackageEntries, WorkspacePackage } from './workspace.mjs' */

export const repository = resolve(import.meta.dirname, '../..');
/** @param {WorkspacePackage} p */
export const publishable = p =>
  p.path.startsWith('packages/') &&
  !generatedDirectory.test(p.path) &&
  p.manifest.private !== true;

/**
 * @param {PackageEntries & { publishConfig?: PackageEntries }} manifest
 * @param {string} [directory]
 * @param {Pick<Tree, 'files'> | null} [tree]
 * @param {boolean} [fromSource]
 * @returns {Record<string, Record<string, string>>}
 */
export function subpaths(manifest, directory, tree, fromSource) {
  const exports = manifest.publishConfig?.exports ?? manifest.exports;
  const paths =
    typeof exports === 'object' &&
    exports !== null &&
    !Array.isArray(exports) &&
    Object.keys(exports).some(k => k.startsWith('.'))
      ? exports
      : { '.': exports };
  return sorted(
    Object.entries(
      directory !== undefined && directory !== ''
        ? expandPatterns(paths, directory, tree, fromSource)
        : paths,
    )
      .filter(([key, v]) => key !== './package.json' && v !== null)
      .map(([key, value]) => {
        /** @type {[string, string][]} */
        const variants = [];
        /** @param {ExportTarget} v @param {string[]} conditions */
        function visit(v, conditions) {
          if (typeof v === 'string') {
            if (/\.d\.[cm]?ts$/.test(v) || conditions.includes('types'))
              variants.push([
                conditions
                  .filter(c => c !== 'types' && c !== 'default')
                  .join('.'),
                v,
              ]);
          } else if (v != null)
            for (const [c, target] of Object.entries(v))
              visit(target, [...conditions, c]);
        }
        visit(value, []);
        const entries = Object.fromEntries(variants);
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value)
        ) {
          const { types } = value;
          if (typeof types === 'string') entries[''] = types;
        }
        if ((entries[''] ?? '') === '' && key === '.') {
          const types = manifest.publishConfig?.types ?? manifest.types;
          if (types !== undefined) entries[''] = types;
        }
        if (entries[''] === '') delete entries[''];
        return [key, sorted(Object.entries(entries))];
      }),
  );
}
/**
 * @param {string} directory
 * @param {string} target
 * @param {(file: string) => boolean} exists
 */
function sourceFile(directory, target, exists) {
  const file = resolve(directory, target);
  if (!file.startsWith(directory + '/dist/'))
    return exists(file) ? file : undefined;
  const rel = file.slice(directory.length + 6);
  if (rel.startsWith('compiled/')) {
    const path = resolve(directory, rel);
    return exists(path) ? path : undefined;
  }
  const stem = resolve(
    directory,
    'src',
    rel.replace(/^types\//, '').replace(/\.d\.[cm]?ts$/, ''),
  );
  return ['.ts', '.tsx', '.d.ts', '.mts', '.cts']
    .map(ext => stem + ext)
    .find(exists);
}
/** @type {ts.CompilerOptions} */
const options = {
  noEmit: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  jsx: ts.JsxEmit.ReactJSX,
  strict: true,
  resolveJsonModule: true,
  types: [],
  skipLibCheck: true,
};
/**
 * @template T
 * @param {(key: string) => T} fn
 * @returns {(key: string) => T}
 */
function memo(fn) {
  /** @type {Map<string, {value: T}>} */
  const cache = new Map();
  return key => {
    const hit = cache.get(key);
    if (hit !== undefined) return hit.value;
    const value = fn(key);
    cache.set(key, { value });
    return value;
  };
}
// External libraries are immutable throughout a history run. Share parsed ASTs
// by filename and blob identity, while each Program owns its own type checker.
export function extractionCache() {
  if (ts.sys.realpath === undefined)
    throw new Error('API extraction requires realpath');
  /** @type {Map<string, {id: string | undefined, source: ts.SourceFile}>} */
  const ast = new Map();
  /** @type {Map<string, ts.ResolvedModuleFull>} */
  const externalResolutions = new Map();
  return {
    ast,
    externalResolutions,
    exists: memo(ts.sys.fileExists),
    dir: memo(ts.sys.directoryExists),
    read: memo(ts.sys.readFile),
    real: memo(ts.sys.realpath),
  };
}
/**
 * @param {ts.TypeChecker} checker
 * @param {ts.Symbol} module
 * @param {Set<ts.Symbol>} [seen]
 * @returns {boolean}
 */
function hasUnknownStar(checker, module, seen = new Set()) {
  if (seen.has(module)) return false;
  seen.add(module);
  for (const file of module.declarations ?? []) {
    if (!ts.isSourceFile(file)) continue;
    for (const decl of file.statements) {
      if (
        !ts.isExportDeclaration(decl) ||
        decl.exportClause !== undefined ||
        decl.moduleSpecifier === undefined
      )
        continue;
      const target = checker.getSymbolAtLocation(decl.moduleSpecifier);
      if (target === undefined || hasUnknownStar(checker, target, seen))
        return true;
    }
  }
  return false;
}
/**
 * @param {{root?: string, ref?: string | undefined, fromSource?: boolean | undefined, packages?: string[] | undefined, tree?: Tree, cache?: ReturnType<typeof extractionCache>}} [input]
 * @returns {Promise<Snapshot>}
 */
export async function extract({
  root = repository,
  ref,
  fromSource = false,
  packages,
  tree,
  cache = extractionCache(),
} = {}) {
  if (ref !== undefined && ref !== '' && !fromSource)
    throw new Error('--ref requires --from-source');
  tree ??= ref !== undefined && ref !== '' ? revision(root, ref) : undefined;
  const workspace = (tree?.packages ?? (await readWorkspace(root))).filter(
    publishable,
  );
  const host = ts.createCompilerHost(options, true);
  /** @param {string} file */
  const virtual = file =>
    file.startsWith(root + '/') &&
    !file.includes('/node_modules/') &&
    !file.endsWith('/node_modules');
  host.fileExists = file =>
    tree !== undefined && virtual(file)
      ? tree.files.has(file)
      : cache.exists(file);
  host.readFile = file =>
    tree !== undefined && virtual(file) ? tree.read(file) : cache.read(file);
  host.directoryExists = file =>
    tree !== undefined && virtual(file)
      ? tree.directories.has(file)
      : cache.dir(file);
  host.realpath = file =>
    tree !== undefined && virtual(file) ? file : cache.real(file);
  host.getSourceFile = (file, language) => {
    const id =
      tree !== undefined && virtual(file) ? tree.files.get(file) : file;
    const prior = cache.ast.get(file);
    if (prior !== undefined && prior.id === id) return prior.source;
    const content = host.readFile(file);
    if (content === undefined) return;
    const source = ts.createSourceFile(file, content, language, true);
    cache.ast.set(file, { id, source });
    return source;
  };
  /** @type {Map<string,string>} */
  const targets = new Map();
  /** @type {Set<string>} */
  const roots = new Set();
  /** @type {[string, Paths][]} */
  const sections = [];
  /** @type {{entry: Entry, file: string, directory: string}[]} */
  const pending = [];
  for (const p of workspace) {
    const selected =
      packages === undefined || packages.includes(p.manifest.name);
    /** @type {Paths} */
    const paths = {};
    if (selected) sections.push([p.manifest.name, paths]);
    const entriesByPath = subpaths(p.manifest, p.directory, tree, fromSource);
    for (const [key, variants] of Object.entries(entriesByPath)) {
      /** @type {Variants} */
      const entries = {};
      if (selected) paths[key] = entries;
      for (const [condition, target] of Object.entries(variants)) {
        const file = fromSource
          ? sourceFile(p.directory, target, host.fileExists)
          : resolve(p.directory, target);
        const available =
          file !== undefined && file !== '' && host.fileExists(file);
        if (selected) {
          const entry = { target, available };
          entries[condition] = entry;
          if (available) {
            roots.add(file);
            pending.push({ entry, file, directory: p.directory });
          }
        }
        if (condition === '' && available)
          targets.set(p.manifest.name + key.slice(1), file);
      }
    }
  }
  const resolver = ts.createModuleResolutionCache(root, s => s, options);
  const workspaceNames = new Set(workspace.map(p => p.manifest.name));
  host.resolveModuleNames = (names, from) =>
    names.map(name => {
      const file = targets.get(name);
      if (file !== undefined)
        return {
          resolvedFileName: file,
          extension: file.endsWith('.d.ts') ? ts.Extension.Dts : extname(file),
        };
      if (
        tree !== undefined &&
        workspaceNames.has(
          name
            .split('/')
            .slice(0, name.startsWith('@') ? 2 : 1)
            .join('/'),
        )
      )
        return;
      const key = from + '\0' + name;
      if (cache.externalResolutions.has(key))
        return cache.externalResolutions.get(key);
      const result = ts.resolveModuleName(
        name,
        from,
        options,
        host,
        resolver,
      ).resolvedModule;
      if (
        from.includes('/node_modules/') &&
        result !== undefined &&
        result.resolvedFileName.includes('/node_modules/')
      )
        cache.externalResolutions.set(key, result);
      return result;
    });
  const program = ts.createProgram([...roots], options, host);
  const checker = program.getTypeChecker();
  for (const { entry, file, directory } of pending) {
    const source = program.getSourceFile(file);
    if (source === undefined) throw new Error(`Missing API source: ${file}`);
    const module = checker.getSymbolAtLocation(source);
    if (module !== undefined) {
      entry.symbols = walk(checker, module, directory);
      if (hasUnknownStar(checker, module)) entry.incomplete = true;
    }
  }
  return {
    version: 1,
    mode: fromSource ? 'source' : 'dist',
    packages: sorted(sections),
  };
}
