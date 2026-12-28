import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodedMappings, TraceMap } from '@jridgewell/trace-mapping';
import { realPath } from './mutation-runtime.mjs';

/** @import {types as t} from '@babel/core' */
/** @import {Profiler} from 'node:inspector' */
/** @import {DecodedSourceMap, EncodedSourceMap} from '@jridgewell/trace-mapping' */
/**
 * @typedef {Map<number, number>} Counts
 * @typedef {Map<string, Counts>} Files
 * @typedef {[number, number][]} Intervals
 * @typedef {(file: string) => string | false} ScopedPath
 * @typedef {{rootDir: string, inScope: (file: string) => boolean}} Scope
 * @typedef {EncodedSourceMap | DecodedSourceMap} SourceMap
 * @typedef {{text: string, map: SourceMap | {version: 3, sources: (string | null)[], mappings: string, names?: string[], sourcesContent?: (string | null)[] | null}, mapPath?: string, rawScriptCoverage?: {functions: Pick<Profiler.FunctionCoverage, 'ranges'>[]}}} Entry
 * @typedef {(node: t.Node) => boolean} Predicate
 * @typedef {{onOnly: Predicate, offOnly?: Predicate, ranOn?: Predicate}} Evidence
 * @typedef {Required<Evidence> & {changed: boolean}} Diff
 * @typedef {{on: Files, off: Files, diff: typeof directDiff}} Channel
 * @typedef {'node' | 'browser'} Runtime
 * @typedef {{id:string, targetRuntime:Runtime, operator:string, filePath:string, start:number, end:number, line:number, offOnly?:boolean, statementBoundary?:boolean, before:string, after:string}} Mutant
 */
/** @type {typeof import('@babel/core')} */
const { parseSync, types } = createRequire(
  new URL('../../../package.json', import.meta.url),
)('@babel/core');

/**
 * @param {Counts} events
 * @param {number} offset
 * @param {number} delta
 */
function bump(events, offset, delta) {
  events.set(offset, (events.get(offset) ?? 0) + delta);
}

/**
 * @param {string} dir
 * @returns {Generator<Profiler.ScriptCoverage>}
 */
export function* readScriptCoverage(dir) {
  for (const name of readdirSync(dir).filter(name => name.endsWith('.json'))) {
    /** @type {{result: Profiler.ScriptCoverage[]}} */
    const { result } = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
    yield* result;
  }
}

/**
 * @param {Profiler.CoverageRange[]} stack
 * @param {number} offset
 */
function popEnded(stack, offset) {
  let last = stack.at(-1);
  while (last !== undefined && last.endOffset <= offset) {
    stack.pop();
    last = stack.at(-1);
  }
}

// Within one V8 script the innermost range wins. Across workers/processes
// counts add. A positive sum also preserves the union of executed ranges.
/**
 * @param {string} dir
 * @param {ScopedPath} scopedPath
 */
function collect(dir, scopedPath) {
  /** @type {Files} */
  const files = new Map();
  for (const { url, functions } of readScriptCoverage(dir)) {
    if (!url.startsWith('file:')) continue;
    const file = scopedPath(fileURLToPath(url));
    if (file === false || file === '') continue;
    const events = files.get(file) ?? new Map();
    files.set(file, events);
    /** @type {Profiler.CoverageRange[]} */
    const stack = [];
    const ranges = functions
      .flatMap(fn => fn.ranges)
      .sort((a, b) =>
        a.startOffset === b.startOffset
          ? b.endOffset - a.endOffset
          : a.startOffset - b.startOffset,
      );
    for (const range of ranges) {
      popEnded(stack, range.startOffset);
      const delta = range.count - (stack.at(-1)?.count ?? 0);
      if (delta !== 0) {
        bump(events, range.startOffset, delta);
        bump(events, range.endOffset, -delta);
      }
      stack.push(range);
    }
  }
  return files;
}

/**
 * @param {Counts | undefined} on
 * @param {Counts | undefined} off
 * @param {boolean} compareCounts
 * @returns {Intervals}
 */
function difference(on = new Map(), off = new Map(), compareCounts = false) {
  /** @type {Intervals} */
  const ranges = [];
  let onCount = 0;
  let offCount = 0;
  let previous = 0;
  for (const offset of [...new Set([...on.keys(), ...off.keys()])].sort(
    (a, b) => a - b,
  )) {
    if (
      onCount > 0 &&
      (compareCounts ? onCount !== offCount : offCount === 0)
    ) {
      const last = ranges.at(-1);
      if (last?.[1] === previous) last[1] = offset;
      else ranges.push([previous, offset]);
    }
    onCount += on.get(offset) ?? 0;
    offCount += off.get(offset) ?? 0;
    previous = offset;
  }
  return ranges;
}

/**
 * @param {Intervals} ranges
 * @param {t.Node} node
 */
function contains(ranges, node) {
  const start = position(node.start);
  return ranges.some(([lo, hi]) => lo <= start && start < hi);
}

/**
 * @param {Counts | undefined} on
 * @param {Counts | undefined} off
 * @param {boolean} compareCounts
 * @returns {Diff}
 */
function directDiff(on, off, compareCounts) {
  const positive = difference(on, off, compareCounts);
  const negative = compareCounts ? [] : difference(off, on);
  /** @type {Intervals | undefined} */
  let executed;
  return {
    changed: positive.length > 0 || negative.length > 0,
    onOnly: node => contains(positive, node),
    offOnly: node => contains(negative, node),
    ranOn: node => contains((executed ??= difference(on)), node),
  };
}

/**
 * @param {string} source
 */
function lineStarts(source) {
  const starts = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1))
    starts.push(i + 1);
  return starts;
}

// Sample the innermost V8 range at each mapped generated column. Both V8
// and source maps count UTF-16 code units, including for non-ASCII bundles.
/**
 * @param {Entry[]} entries
 * @param {string} rootDir
 * @param {ScopedPath} scopedPath
 */
function mappedPoints(entries, rootDir, scopedPath) {
  /** @type {Files} */
  const files = new Map();
  for (const { text, map, mapPath, rawScriptCoverage } of entries) {
    if (rawScriptCoverage === undefined)
      throw new Error('Missing raw V8 coverage');
    /** @type {Files} */
    const entryFiles = new Map();
    const trace = new TraceMap(
      {
        ...map,
        names: map.names ?? [],
        sourcesContent: map.sourcesContent ?? [],
      },
      mapPath,
    );
    const sources = trace.resolvedSources.map((name, index) => {
      const file = scopedPath(
        name.startsWith('file:')
          ? fileURLToPath(name)
          : path.resolve(rootDir, name),
      );
      if (file === false || file === '') return;
      const content = readFileSync(file, 'utf8');
      if (
        map.sourcesContent?.[index] != null &&
        map.sourcesContent[index] !== content
      )
        return;
      const points = entryFiles.get(file) ?? new Map();
      entryFiles.set(file, points);
      return { starts: lineStarts(content), points };
    });
    if (!sources.some(Boolean)) continue;
    const ranges = rawScriptCoverage.functions
      .flatMap(fn => fn.ranges)
      .sort((a, b) =>
        a.startOffset === b.startOffset
          ? b.endOffset - a.endOffset
          : a.startOffset - b.startOffset,
      );
    const starts = lineStarts(text);
    /** @type {Profiler.CoverageRange[]} */
    const stack = [];
    let next = 0;
    for (const [line, segments] of decodedMappings(trace).entries()) {
      for (const segment of segments) {
        if (segment.length === 1) continue;
        const [column, index, origLine, origColumn] = segment;
        const src = sources[index];
        if (src === undefined) continue;
        const offset = position(starts[line]) + column;
        for (
          let range = ranges[next];
          range !== undefined && range.startOffset <= offset;
          range = ranges[++next]
        ) {
          popEnded(stack, range.startOffset);
          stack.push(range);
        }
        popEnded(stack, offset);
        const original = position(src.starts[origLine]) + origColumn;
        src.points.set(
          original,
          Math.max(src.points.get(original) ?? 0, stack.at(-1)?.count ?? 0),
        );
      }
    }
    // Duplicate mappings within a script describe the same execution. Separate
    // script instances (including reloads and other pages) contribute counts.
    for (const [file, points] of entryFiles) {
      const total = files.get(file) ?? new Map();
      for (const [offset, count] of points) bump(total, offset, count);
      files.set(file, total);
    }
  }
  return files;
}

/** @param {number | null | undefined} value */
function position(value) {
  if (value == null) throw new Error('Missing source position');
  return value;
}

// Prefer the exact start, otherwise the first mapped point (even a zero)
// in the entry expression/first statement. Never search for a later hit or
// cross from a conditional's test into one of its arms to infer entry.
/** @param {t.Node} node */
function entryEnd(node) {
  let end = position(node.end);
  types.traverseFast(node, child => {
    if (position(child.start) >= end) return types.traverseFast.skip;
    if (types.isBlockStatement(child) && child.body[0] !== undefined)
      end = Math.min(end, position(child.body[0].end));
    else if (types.isIfStatement(child) || types.isConditionalExpression(child))
      end = Math.min(end, position(child.test.end));
    else if (types.isLogicalExpression(child))
      end = Math.min(end, position(child.left.end));
    else if (types.isFunction(child))
      end = Math.min(end, position(child.body.start));
    return undefined;
  });
  return end;
}

/**
 * @param {Counts | undefined} a
 * @param {Counts | undefined} b
 * @param {boolean} compareCounts
 * @returns {Diff}
 */
function mappedDiff(a = new Map(), b = new Map(), compareCounts) {
  const offsets = [...new Set([...a.keys(), ...b.keys()])].sort(
    (x, y) => x - y,
  );
  /**
   * @param {t.Node} node
   */
  function atEntry(node) {
    const start = position(node.start);
    if (a.has(start) || b.has(start)) return start;
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (position(offsets[mid]) < start) lo = mid + 1;
      else hi = mid;
    }
    const offset = offsets[lo];
    return offset !== undefined &&
      offset < position(node.end) &&
      offset < entryEnd(node)
      ? offset
      : undefined;
  }
  /** @param {number | undefined} i */
  const on = i => (i === undefined ? 0 : (a.get(i) ?? 0));
  /** @param {number | undefined} i */
  const off = i => (i === undefined ? 0 : (b.get(i) ?? 0));
  /** @param {number | undefined} i */
  const positive = i =>
    on(i) > 0 && (compareCounts ? on(i) !== off(i) : off(i) === 0);
  /** @param {number | undefined} i */
  const negative = i => !compareCounts && off(i) > 0 && on(i) === 0;
  return {
    changed: offsets.some(i => positive(i) || negative(i)),
    onOnly: node => positive(atEntry(node)),
    offOnly: node => negative(atEntry(node)),
    ranOn: node => on(atEntry(node)) > 0,
  };
}

/**
 * @param {Entry[]} on
 * @param {Entry[]} off
 * @param {string} rootDir
 * @param {ScopedPath} scopedPath
 * @returns {Channel}
 */
function mappedCoverage(on, off, rootDir, scopedPath) {
  return {
    on: mappedPoints(on, rootDir, scopedPath),
    off: mappedPoints(off, rootDir, scopedPath),
    diff: mappedDiff,
  };
}

/**
 * @param {string} onDir
 * @param {string} offDir
 * @param {Scope & {bundledOn?: Entry[], bundledOff?: Entry[]}} options
 */
export function discoverMutants(
  onDir,
  offDir,
  { rootDir, inScope, bundledOn = [], bundledOff = [] },
) {
  // Keep direct-only paths/IDs unchanged. When joining sources, key both
  // channels by physical path so a linked module is parsed and emitted once.
  /** @type {(file: string) => string} */
  const normalize =
    bundledOn.length > 0 || bundledOff.length > 0 ? realPath : file => file;
  /** @type {Map<string, string | false>} */
  const paths = new Map();
  /**
   * @param {string} file
   */
  function scopedPath(file) {
    const cached = paths.get(file);
    if (cached !== undefined) return cached;
    const resolved = normalize(file);
    const selected = inScope(resolved) && resolved;
    paths.set(file, selected);
    return selected;
  }
  return discoverCoverage(normalize(rootDir), 'node', [
    {
      on: collect(onDir, scopedPath),
      off: collect(offDir, scopedPath),
      diff: directDiff,
    },
    mappedCoverage(bundledOn, bundledOff, rootDir, scopedPath),
  ]);
}

/**
 * @param {Entry[]} on
 * @param {Entry[]} off
 * @param {Scope} options
 */
export function discoverBrowserMutants(on, off, { rootDir, inScope }) {
  return discoverCoverage(rootDir, 'browser', [
    mappedCoverage(on, off, rootDir, file => inScope(file) && file),
  ]);
}

/**
 * @param {string} rootDir
 * @param {Runtime} runtime
 * @param {Channel[]} channels
 */
function discoverCoverage(rootDir, runtime, channels) {
  const files = [...new Set(channels.flatMap(({ on }) => [...on.keys()]))];
  /**
   * @param {boolean} compareCounts
   */
  function pass(compareCounts) {
    return discover(rootDir, files, runtime, file => {
      const diffs = channels
        .filter(({ on, off }) => on.has(file) || off.has(file))
        .map(({ on, off, diff }) =>
          diff(on.get(file), off.get(file), compareCounts),
        );
      if (!diffs.some(d => d.changed)) return;
      // Either execution path can identify a branch in the same original AST.
      /** @type {Predicate} */
      const onOnly = n => diffs.some(d => d.onOnly(n));
      if (compareCounts) return { onOnly };
      if (diffs.length === 1) return diffs[0];
      return {
        onOnly,
        offOnly: n => diffs.some(d => d.offOnly(n)),
        ranOn: n => diffs.some(d => d.ranOn(n)),
      };
    });
  }
  const candidates = pass(false);
  return candidates.length > 0 ? candidates : pass(true);
}

/**
 * @param {string} rootDir
 * @param {string[]} files
 * @param {Runtime} targetRuntime
 * @param {(file: string) => Evidence | undefined} coverage
 */
function discover(rootDir, files, targetRuntime, coverage) {
  /** @type {Map<string, Mutant>} */
  const candidates = new Map();
  const parsed = [];
  const statementBoundaries = new Set();
  for (const filePath of files.sort()) {
    const diff = coverage(filePath);
    if (diff === undefined) continue;
    const source = readFileSync(filePath, 'utf8');
    const ast = parseSync(source, {
      filename: filePath,
      babelrc: false,
      configFile: false,
      sourceType: 'unambiguous',
      parserOpts: { plugins: ['jsx'] },
    });
    if (ast == null) throw new Error(`Cannot parse ${filePath}`);
    parsed.push({ filePath, diff, source, ast });
  }
  for (const { filePath, diff, source, ast } of parsed) {
    // Attribute each branch to its entry offset so an ON-only inner branch
    // does not implicate every enclosing conditional.
    /** @param {t.Node | null | undefined} node */
    const entered = node => node != null && diff.onOnly(node);
    /** @param {t.Node} node */
    const slice = node =>
      source.slice(position(node.start), position(node.end));
    /**
     * @param {t.Node} node
     */
    function expression(node) {
      const value = slice(node);
      return types.isIdentifier(node) ||
        types.isMemberExpression(node) ||
        types.isCallExpression(node)
        ? value
        : `(${value})`;
    }
    /**
     * @param {string} operator
     * @param {t.Node} target
     * @param {string} after
     * @param {boolean} offOnly
     */
    function emit(operator, target, after, offOnly = false) {
      const start = position(target.start);
      const end = position(target.end);
      const before = slice(target);
      const variant =
        operator === 'FlipCondition' ? `${operator}=${after}` : operator;
      const id = `${path.relative(rootDir, filePath)}:${start}-${end}:${variant}`;
      if (before !== after) {
        candidates.set(id, {
          id,
          targetRuntime,
          operator,
          filePath,
          start,
          end,
          line: position(target.loc?.start.line),
          ...(offOnly && { offOnly }),
          before,
          after,
        });
      }
    }
    types.traverseFast(ast, node => {
      // A leading '(' can continue the previous statement across an ASI
      // boundary. Only prefix a semicolon inside a statement list, never
      // between an unbraced if/loop/label and its body.
      const statements = types.isSwitchCase(node)
        ? node.consequent
        : 'body' in node
          ? node.body
          : undefined;
      if (Array.isArray(statements)) {
        for (const stmt of statements) {
          if (types.isExpressionStatement(stmt))
            statementBoundaries.add(`${filePath}:${stmt.start}`);
        }
      }
      if (types.isIfStatement(node) || types.isConditionalExpression(node)) {
        for (const forceConsequent of [false, true]) {
          const branch = forceConsequent ? node.alternate : node.consequent;
          const other = forceConsequent ? node.consequent : node.alternate;
          const skippedInOn =
            types.isIfStatement(node) &&
            forceConsequent &&
            node.alternate == null &&
            diff.ranOn?.(node.test) === true &&
            diff.offOnly?.(node.consequent) === true;
          if (
            !entered(branch) &&
            !skippedInOn &&
            !(
              branch != null &&
              diff.ranOn?.(branch) === true &&
              other != null &&
              diff.offOnly?.(other) === true
            )
          )
            continue;
          if (types.isIfStatement(node)) {
            emit('FlipCondition', node.test, String(forceConsequent));
          } else {
            emit(
              forceConsequent
                ? 'TernaryConsequentOnly'
                : 'TernaryAlternateOnly',
              node,
              expression(forceConsequent ? node.consequent : node.alternate),
            );
          }
        }
      } else if (
        types.isLogicalExpression(node) &&
        ['||', '??'].includes(node.operator) &&
        diff.offOnly?.(node.right) === true
      ) {
        emit('FallbackOnly', node, expression(node.right), true);
      } else if (
        types.isLogicalExpression(node, { operator: '&&' }) &&
        entered(node.right)
      ) {
        emit('ShortCircuitFalse', node, 'false');
      } else if (types.isAwaitExpression(node) && entered(node)) {
        emit('RemoveAwait', node, expression(node.argument));
      } else if (
        types.isLogicalExpression(node) &&
        ['||', '??'].includes(node.operator) &&
        entered(node)
      ) {
        emit('FallbackOnly', node, expression(node.right));
      }
    });
  }
  if (candidates.size === 0) {
    for (const { filePath, diff, source, ast } of parsed) {
      /** @param {t.Node | null | undefined} node */
      const entered = node => node != null && diff.onOnly(node);
      /** @param {t.Node} node */
      const slice = node =>
        source.slice(position(node.start), position(node.end));
      /**
       * @param {t.CallExpression} target
       */
      function emitSkip(target) {
        const start = position(target.start);
        const end = position(target.end);
        const before = slice(target);
        const id = `${path.relative(rootDir, filePath)}:${start}-${end}:SkipStatement`;
        if (before !== 'void 0') {
          candidates.set(id, {
            id,
            targetRuntime,
            operator: 'SkipStatement',
            filePath,
            start,
            end,
            line: position(target.loc?.start.line),
            before,
            after: 'void 0',
          });
        }
      }
      types.traverseFast(ast, node => {
        if (
          types.isExpressionStatement(node) &&
          types.isCallExpression(node.expression) &&
          entered(node.expression)
        ) {
          emitSkip(node.expression);
        } else if (
          types.isArrowFunctionExpression(node) &&
          types.isCallExpression(node.body) &&
          entered(node.body)
        ) {
          emitSkip(node.body);
        }
      });
    }
  }
  for (const mutant of candidates.values()) {
    if (statementBoundaries.has(`${mutant.filePath}:${mutant.start}`))
      mutant.statementBoundary = true;
  }
  return [...candidates.values()];
}
