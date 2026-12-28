import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isPublishedPackage } from './graph.mjs';
import { fieldChanged } from './manifests.mjs';
import { matches } from './rules.mjs';
import { astMatches, introduced } from './source.mjs';

/**
 * @import {Tree, ChangedFile, Manifest, HunkRanges} from './git.mjs'
 * @import {Rules, PrimitiveRule} from './rules.mjs'
 * @typedef {ReturnType<typeof astMatches>[number]} AstHit
 * @typedef {{fileCount:number,totalLines:number,added:number,removed:number,reachablePackages:number,firstFile?:string|undefined}} Metrics
 * @typedef {{files:ChangedFile[], metrics:Metrics, base:Tree, head:Tree, rangesFor:(path:string)=>HunkRanges, config:Rules}} MatchContext
 */

/** @param {string} file @param {Tree} tree @param {HunkRanges['after']} ranges @param {string|undefined} regex */
function diffMatches(file, tree, ranges, regex) {
  if (regex === undefined || ranges.length === 0) return [];
  const lines = tree.read(file).split('\n');
  const pattern = new RegExp(regex);
  const hits = [];
  for (const [start, end] of ranges) {
    for (let line = start; line <= end; line++) {
      const hit = pattern.exec(String(lines[line - 1]));
      if (hit !== null) hits.push({ line, match: hit[0] });
    }
  }
  return hits;
}

/** @param {PrimitiveRule} rule @param {string} file @param {MatchContext} context */
function manifestMatches(rule, file, { base, head, config }) {
  if (!matches(file, config.paths.packageFiles)) return;
  const dir = posix.dirname(file);
  /** @type {Manifest} */
  let previous;
  /** @type {Manifest} */
  let current;
  try {
    previous = base.manifest(dir) ?? {};
    current = head.manifest(dir) ?? {};
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (
    rule.publishedOnly === true &&
    !(
      isPublishedPackage(base, dir, previous, config) ||
      isPublishedPackage(head, dir, current, config)
    )
  )
    return;
  /** @param {unknown} a @param {unknown} b */
  function changed(a, b) {
    return [
      ...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]),
    ].filter(
      key =>
        !isDeepStrictEqual(
          a == null ? undefined : Reflect.get(Object(a), key),
          b == null ? undefined : Reflect.get(Object(b), key),
        ),
    );
  }
  const fields = (
    rule.fields ?? [
      ...new Set([...Object.keys(previous), ...Object.keys(current)]),
    ]
  ).filter(key => fieldChanged(key, previous, current));
  const deps = [
    ...new Set(
      config.packages.depGroups.flatMap(group =>
        changed(previous[group], current[group]),
      ),
    ),
  ].filter(
    name => rule.dependencies === undefined || matches(name, rule.dependencies),
  );
  if (
    (rule.fields !== undefined && fields.length === 0) ||
    (rule.dependencies !== undefined && deps.length === 0)
  )
    return;
  return fields.length > 0 || deps.length > 0 ? { fields, deps } : undefined;
}

/** @param {string} path @param {PrimitiveRule} rule @param {HunkRanges} ranges @param {Tree} base @param {Tree} head */
function changedAstMatches(path, rule, ranges, base, head) {
  /** @param {AstHit[]} hits @param {HunkRanges['after']} lines @param {'base'|'head'} side */
  function touched(hits, lines, side) {
    const result = [];
    for (const { start, end, symbol } of hits) {
      const range = lines.find(([a, b]) => a <= end && start <= b);
      if (range !== undefined)
        result.push({ symbol, side, line: Math.max(start, range[0]) });
    }
    return result;
  }
  /** @param {Tree} tree */
  const inspect = tree => astMatches(tree.read(path), path, rule);
  if (rule.direction === 'both') {
    return [
      ...(ranges.after.length > 0
        ? touched(inspect(head), ranges.after, 'head')
        : []),
      ...(ranges.before.length > 0
        ? touched(inspect(base), ranges.before, 'base')
        : []),
    ];
  }
  const removed = rule.direction === 'removed';
  const lines = removed ? ranges.before : ranges.after;
  if (lines.length === 0) return [];
  const other = inspect(removed ? head : base);
  const candidates = inspect(removed ? base : head)
    .map(hit => {
      const range = lines.find(([a, b]) => a <= hit.end && hit.start <= b);
      const line =
        range === undefined ? undefined : Math.max(hit.start, range[0]);
      // Cancel untouched copies first, then overlaps, then newly started nodes.
      const priority = range === undefined ? 0 : line === hit.start ? 2 : 1;
      return { ...hit, line, priority };
    })
    .sort((a, b) => a.priority - b.priority);
  /** @param {AstHit} hit */
  const exact = hit => JSON.stringify([hit.symbol, hit.fingerprint]);
  const unmatched = introduced(other, candidates, exact);
  const unmatchedOther = introduced(candidates, other, exact);
  return introduced(unmatchedOther, unmatched, hit => hit.symbol)
    .filter(
      /** @param {AstHit} hit @returns {hit is AstHit & {line:number,priority:number}} */
      hit =>
        'line' in hit &&
        typeof hit.line === 'number' &&
        'priority' in hit &&
        typeof hit.priority === 'number',
    )
    .sort((a, b) => b.priority - a.priority)
    .map(({ symbol, line }) => ({
      symbol,
      line,
      side: removed ? 'base' : 'head',
    }));
}

/** @type {[keyof PrimitiveRule & `${"min"|"max"}${string}`, Exclude<keyof Metrics,'firstFile'>][]} */
const thresholds = [
  ['minFiles', 'fileCount'],
  ['maxFiles', 'fileCount'],
  ['minLines', 'totalLines'],
  ['maxLines', 'totalLines'],
  ['minAdded', 'added'],
  ['minRemoved', 'removed'],
  ['minReachablePackages', 'reachablePackages'],
];
/** @param {PrimitiveRule} rule @param {MatchContext} context */
export function matchPrimitive(rule, context) {
  const { files, metrics, base, head, rangesFor, config } = context;
  if (rule.type === 'stats') {
    for (const [key, metric] of thresholds) {
      if (rule[key] === undefined) continue;
      if (
        key.startsWith('min')
          ? metrics[metric] < rule[key]
          : metrics[metric] > rule[key]
      )
        return;
    }
    return metrics;
  }
  const scoped = files.filter(
    f =>
      (rule.files === undefined || matches(f.path, rule.files)) &&
      (rule.exclude === undefined || !matches(f.path, rule.exclude)) &&
      (rule.statuses === undefined || rule.statuses.includes(f.status)),
  );
  if (
    scoped[0] === undefined ||
    (rule.match === 'all' && scoped.length !== files.length)
  )
    return;
  if (rule.type === 'path')
    return {
      files: scoped.map(f => f.path),
      file: scoped[0].path,
      count: scoped.length,
    };
  if (rule.type === 'manifest') {
    const hits = [];
    for (const { path, binary } of scoped) {
      if (binary) continue;
      const hit = manifestMatches(rule, path, context);
      if (hit !== undefined) hits.push({ file: path, ...hit });
    }
    if (hits[0] === undefined) return;
    return {
      file: hits[0].file,
      fields: [...new Set(hits.flatMap(h => h.fields))],
      deps: [...new Set(hits.flatMap(h => h.deps))],
      files: [...new Set(hits.map(h => h.file))],
      count: hits.length,
    };
  }
  const hits = [];
  for (const { path, binary } of scoped) {
    if (binary) continue;
    if (rule.type === 'ast' && !matches(path, config.paths.sourceFiles))
      continue;
    const ranges = rangesFor(path);
    let evidence;
    if (rule.type === 'ast') {
      evidence = changedAstMatches(path, rule, ranges, base, head);
    } else {
      evidence = [
        ...diffMatches(path, head, ranges.after, rule.addedRegex),
        ...diffMatches(path, base, ranges.before, rule.removedRegex),
      ];
    }
    for (const hit of evidence)
      hits.push({ file: path, location: `${path}:${hit.line}`, ...hit });
  }
  if (hits[0] === undefined) return;
  return {
    ...hits[0],
    files: [...new Set(hits.map(h => h.file))],
    count: hits.length,
  };
}
