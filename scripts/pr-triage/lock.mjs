import { isDeepStrictEqual } from 'node:util';
import { defaultRules } from './rules.mjs';

/**
 * @typedef {{section: string, key: string, start: number, line: number}} Entry
 * @typedef {Entry & {end: number, raw: string}} Block
 * @typedef {ReturnType<typeof lockIndex>} LockIndex
 * @typedef {(name: string) => boolean} Predicate
 * @typedef {{code: 'implicit-dependency', dir: string, name: string, from: string | null, to: string | null, line: number, side: 'head' | 'base'} | {code: 'lock-drift', packages: string[], importers: string[]}} LockAlert
 */

// Index the actual pnpm text rather than reserializing YAML: duplicate keys,
// order, whitespace and the final newline are evidence for the two byte proofs.
/**
 * @param {string} value
 */
const unquote = value => value.replace(/^(['"])(.*)\1$/, '$2');
/**
 * @param {string} value
 */
const plainVersion = value => unquote(value).replace(/\([\s\S]*$/, '');
/**
 * @param {string} text
 */
export function lockIndex(text) {
  /** @type {Block[]} */
  const blocks = [];
  let section = '',
    line = 0,
    last = 0;
  /** @type {Entry | undefined} */
  let pending;
  /**
   * @param {number} end
   */
  function finish(end) {
    if (pending !== undefined)
      blocks.push({ ...pending, end, raw: text.slice(pending.start, end) });
    pending = undefined;
  }
  for (const match of text.matchAll(/^[^\r\n]+\r?$/gm)) {
    const str = match[0].replace(/\r$/, '');
    if (!/^\S|^ {2}\S/.test(str)) continue;
    finish(match.index);
    if (!str.startsWith(' ')) {
      section = str.replace(/:.*$/, '');
      continue;
    }
    if (!['packages', 'importers', 'snapshots'].includes(section)) continue;
    const key = /^ {2}(.+?):(?:\s+\{\})?\s*$/.exec(str)?.[1];
    if (key === undefined || key === '')
      throw new Error(`无法识别 pnpm-lock.yaml 的 ${section} 条目：${str}`);
    line += (text.slice(last, match.index).match(/\n/g) ?? []).length;
    last = match.index;
    pending = {
      section,
      key: unquote(key),
      start: match.index,
      line: line + 1,
    };
  }
  finish(text.length);
  return {
    text,
    blocks,
    importers: new Map(
      blocks.filter(b => b.section === 'importers').map(b => [b.key, b]),
    ),
  };
}

/**
 * @param {LockIndex} before
 * @param {string} post
 * @param {Block[]} remove
 */
function exactRemoval(before, post, remove) {
  if (remove.length === 0 || before.text.includes('�') || post.includes('�'))
    return false;
  let cursor = 0;
  const kept = [];
  for (const b of remove) {
    kept.push(before.text.slice(cursor, b.start));
    cursor = b.end;
  }
  return kept.join('') + before.text.slice(cursor) === post;
}
/**
 * @param {LockIndex} before
 * @param {LockIndex} after
 */
export function deduplicated(before, after) {
  const next = after.blocks;
  /** @type {Map<string, number>} */
  const kept = new Map();
  const remove = [];
  /**
   * @param {Block} b
   */
  const id = b => `${b.section}\0${b.raw}`;
  for (const b of next) kept.set(id(b), (kept.get(id(b)) ?? 0) + 1);
  let i = 0;
  for (const b of before.blocks) {
    const candidate = next[i];
    if (candidate !== undefined && id(candidate) === id(b)) {
      i++;
      continue;
    }
    if (b.section === 'importers' || kept.get(id(b)) !== 1) return [];
    remove.push(b);
  }
  if (i !== next.length) return [];
  return exactRemoval(before, after.text, remove)
    ? remove.map(b => `${b.section}/${b.key}`)
    : [];
}
/**
 * @param {string} key
 * @param {Iterable<string>} dirs
 */
export function retiredKey(key, dirs) {
  for (const dir of dirs)
    if (key === dir || key.startsWith(`${dir}/`)) return true;
  return false;
}
/**
 * @param {LockIndex} before
 * @param {string} post
 * @param {Iterable<string>} dirs
 */
export function retirementOnly(before, post, dirs) {
  return exactRemoval(
    before,
    post,
    before.blocks.filter(
      b => b.section === 'importers' && retiredKey(b.key, dirs),
    ),
  );
}

/**
 * @param {Block} block
 */
const normalized = block =>
  block.raw
    .trimEnd()
    .replace(/^(\s+(?:version|[^:\n]+): )([^\s(]+)\([^\n]*$/gm, '$1$2');
/**
 * @param {Block|undefined} block
 * @param {string} implicitGroup
 */
function resolutions(block, implicitGroup) {
  /** @type {Map<string, {version: string, line: number}>} */
  const entries = new Map();
  if (block === undefined) return entries;
  let group, dep;
  for (const [i, line] of block.raw.split('\n').entries()) {
    if (/^ {4}\S/.test(line)) group = line.trim();
    if (group !== `${implicitGroup}:`) continue;
    if (/^ {6}\S/.test(line)) dep = unquote(line.trim().replace(/:$/, ''));
    if (dep !== undefined && dep !== '' && /^ {8}version: /.test(line))
      entries.set(dep, {
        version: plainVersion(line.trim().slice(9)),
        line: block.line + i,
      });
  }
  return entries;
}

// Compare sets of (package, base version, resolved dependencies), not peer IDs.
/**
 * @param {LockIndex} index
 * @param {Predicate} isCore
 */
function coreSnapshots(index, isCore) {
  /** @type {Map<string, Set<string>>} */
  const result = new Map();
  for (const b of index.blocks) {
    if (b.section !== 'snapshots') continue;
    const key = plainVersion(b.key),
      name = key.slice(0, key.lastIndexOf('@'));
    if (!isCore(name)) continue;
    let versions = result.get(name);
    if (versions === undefined) {
      versions = new Set();
      result.set(name, versions);
    }
    const body = normalized(b).split('\n').slice(1).join('\n');
    versions.add(`${key}\n${body}`);
  }
  return result;
}

/**
 * @param {LockIndex} before
 * @param {LockIndex} after
 * @param {{targetDirs: ReadonlySet<string>, checkDrift: boolean, isCore: Predicate, implicitPackage: Predicate, implicitGroup?: string}} options
 */
export function lockAlerts(
  before,
  after,
  {
    targetDirs,
    checkDrift,
    isCore,
    implicitPackage,
    implicitGroup = defaultRules.packages.implicitGroup,
  },
) {
  /** @type {LockAlert[]} */
  const alerts = [];
  const extra = [];
  for (const dir of new Set([
    ...before.importers.keys(),
    ...after.importers.keys(),
  ])) {
    const a = before.importers.get(dir),
      b = after.importers.get(dir);
    if (a !== undefined && b !== undefined && normalized(a) === normalized(b))
      continue;
    if (checkDrift && !targetDirs.has(dir)) extra.push(dir);
    if (!implicitPackage(dir)) continue;
    const oldDeps = resolutions(a, implicitGroup),
      deps = resolutions(b, implicitGroup);
    for (const name of new Set([...oldDeps.keys(), ...deps.keys()])) {
      const old = oldDeps.get(name),
        next = deps.get(name);
      if (old?.version === next?.version) continue;
      const line = next?.line ?? b?.line ?? old?.line;
      if (line !== undefined)
        alerts.push({
          code: 'implicit-dependency',
          dir,
          name,
          from: old?.version ?? null,
          to: next?.version ?? null,
          line,
          side: b !== undefined ? 'head' : 'base',
        });
    }
  }
  if (checkDrift) {
    // Drift is checked only when none of the manifest targets is a core package.
    const a = coreSnapshots(before, isCore);
    const b = coreSnapshots(after, isCore);
    const packages = [...new Set([...a.keys(), ...b.keys()])]
      .filter(k => !isDeepStrictEqual(a.get(k), b.get(k)))
      .sort();
    if (extra.length > 0 || packages.length > 0)
      alerts.unshift({ code: 'lock-drift', packages, importers: extra });
  }
  return alerts;
}
