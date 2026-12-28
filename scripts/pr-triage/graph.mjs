import { posix } from 'node:path';
import { defaultRules, matches } from './rules.mjs';

/** @typedef {ReturnType<typeof import('./git.mjs').tree>} Tree */
/** @typedef {typeof defaultRules} Rules */
/** @typedef {ReadonlyArray<{path: string}>} ProductionFiles */
/** @typedef {{dir: string, name: string, path: string[]}} ReachablePackage */

/**
 * @param {Tree} tree
 * @param {string} path
 */
export function workspaceOwner(tree, path) {
  let dir = posix.dirname(path);
  while (dir !== '.' && !tree.workspaces.has(dir)) dir = posix.dirname(dir);
  return dir;
}

/**
 * @param {Tree} tree
 * @param {string} dir
 * @param {ReturnType<Tree['manifest']>} manifest
 * @param {Rules} rules
 * @returns {boolean}
 */
export function isPublishedPackage(tree, dir, manifest, rules) {
  return (
    tree.workspaces.has(dir) &&
    Boolean(manifest?.name) &&
    manifest?.private !== true &&
    matches(dir, rules.paths.publishedDirs)
  );
}

/**
 * @param {Tree} tree
 * @param {ProductionFiles} productionFiles
 * @param {Rules} rules
 */
function workspaceGraph(tree, productionFiles, rules) {
  /** @type {Map<string, string[]>} */
  const consumers = new Map();
  /** @type {Map<string, string>} */
  const published = new Map();
  let complete = true;
  for (const dir of tree.workspaces) {
    let manifest;
    try {
      manifest = tree.manifest(dir);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      complete = false;
      continue;
    }
    if (manifest == null) continue;
    const { name } = manifest;
    if (name === undefined || Boolean(name) === false) continue;
    // Test apps can omit "private". Only packages/ workspaces are released.
    if (isPublishedPackage(tree, dir, manifest, rules))
      published.set(dir, name);
    const groups = rules.packages.runtimeDepGroups;
    for (const dep of new Set(
      groups.flatMap(group => Object.keys(manifest[group] ?? {})),
    )) {
      const names = consumers.get(dep);
      if (names === undefined) consumers.set(dep, [name]);
      else names.push(name);
    }
  }
  /** @type {Map<string, string>} */
  const changed = new Map();
  for (const { path } of productionFiles) {
    if (!tree.paths.has(path)) continue;
    const dir = workspaceOwner(tree, path);
    const name = published.get(dir);
    if (name !== undefined) changed.set(dir, name);
  }
  return { changed, published, consumers, complete };
}

/**
 * @param {ReturnType<typeof workspaceGraph>} graph
 * @param {ReadonlySet<string>} seeds
 * @returns {ReachablePackage[]}
 */
function reachableInTree({ published, consumers }, seeds) {
  // Multi-source BFS seeds have distance zero. Each name is queued only once,
  // including private intermediate packages and members of dependency cycles.
  const roots = [...new Set(published.values())]
    .filter(name => seeds.has(name))
    .sort();
  // Map iteration visits newly appended entries in FIFO order.
  const paths = new Map(roots.map(name => [name, [name]]));
  for (const [name, path] of paths) {
    for (const consumer of consumers.get(name) ?? []) {
      if (paths.has(consumer)) continue;
      paths.set(consumer, [...path, consumer]);
    }
  }
  const reachable = [];
  for (const [dir, name] of published) {
    const path = paths.get(name);
    if (path !== undefined) reachable.push({ dir, name, path });
  }
  return reachable;
}

/**
 * @param {Tree} base
 * @param {Tree} head
 * @param {ProductionFiles} productionFiles
 * @param {Rules} [rules]
 */
export function packageImpact(
  base,
  head,
  productionFiles,
  rules = defaultRules,
) {
  // Traverse separately so a chain never mixes an old edge with a new one.
  const before = workspaceGraph(base, productionFiles, rules);
  const after = workspaceGraph(head, productionFiles, rules);
  const seeds = new Set([
    ...before.changed.values(),
    ...after.changed.values(),
  ]);
  /** @type {Map<string, ReachablePackage>} */
  const byDir = new Map();
  // On equal-length paths keep the evidence from head.
  for (const pkg of [
    ...reachableInTree(after, seeds),
    ...reachableInTree(before, seeds),
  ]) {
    const previous = byDir.get(pkg.dir);
    if (previous === undefined || pkg.path.length < previous.path.length)
      byDir.set(pkg.dir, pkg);
  }
  return {
    changed: new Set([...before.changed.keys(), ...after.changed.keys()]),
    complete: before.complete && after.complete,
    reachablePackages: [...byDir.values()].sort((a, b) =>
      a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0,
    ),
  };
}
