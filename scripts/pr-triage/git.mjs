import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

/** @typedef {ReturnType<typeof tree>} Tree */
/** @typedef {{path: string, status: 'A' | 'D' | 'M', added: number, removed: number, binary: boolean}} ChangedFile */
/** @typedef {{before: [number, number][], after: [number, number][]}} HunkRanges */
/** @typedef {Record<string, unknown> & {name?: string, private?: boolean}} Manifest */
/** @typedef {{input: string, encoding: null}} BatchOptions */

/**
 * @overload
 * @param {string[]} args
 * @returns {string}
 */
/**
 * @overload
 * @param {string[]} args
 * @param {BatchOptions} options
 * @returns {Buffer}
 */
/**
 * @param {string[]} args
 * @param {BatchOptions} [options]
 */
function runGit(args, options) {
  return execFileSync(
    'git',
    ['--no-optional-locks', '--literal-pathspecs', ...args],
    {
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 128 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
      ...options,
    },
  );
}

/** @param {...string} args */
export const git = (...args) => runGit(args);

/** @param {string} rev */
export function resolve(rev) {
  try {
    return git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${rev}^{commit}`,
    ).trim();
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      error.status === 1
    )
      throw new Error(`无法解析本地提交 ${rev}`);
    throw error;
  }
}

// pnpm's block list as used by this repository. Do not silently truncate a
// workspace when given a different YAML representation.
/** @param {string} text */
export function workspacePatterns(text) {
  if (text === '') return [];
  const lines = text.split(/\r?\n/),
    i = lines.findIndex(s => /^packages:\s*(?:#.*)?$/.test(s));
  if (i < 0) throw new Error('pnpm-workspace.yaml 需要 packages 多行列表');
  const patterns = [];
  for (const line of lines.slice(i + 1)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^\w/.test(line)) break;
    const item = /^\s*-\s+(?:'([^']+)'|"([^"]+)"|([^\s#]+))\s*(?:#.*)?$/.exec(
      line,
    );
    const pattern = item?.[1] ?? item?.[2] ?? item?.[3];
    if (pattern === undefined) throw new Error(`无法识别工作区目录：${line}`);
    patterns.push(pattern);
  }
  return patterns;
}

// All lookups, including unchanged callers and manifests, use the selected tree.
/** @param {string} rev */
export function tree(rev) {
  /** @type {Map<string, {mode: string, oid: string}>} */
  const paths = new Map();
  for (const record of git('ls-tree', '-rz', rev).split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    if (mode === undefined || oid === undefined)
      throw new Error(`无法读取 ${rev}:${record.slice(tab + 1)}`);
    paths.set(record.slice(tab + 1), { mode, oid });
  }
  /** @type {Map<string, string>} */
  const cache = new Map();
  /** @param {string} path */
  const read = path => {
    const entry = paths.get(path);
    if (entry === undefined) return '';
    const cached = cache.get(path);
    if (cached !== undefined) return cached;
    const blob = git('cat-file', 'blob', entry.oid);
    cache.set(path, blob);
    return blob;
  };
  /** @type {Map<string, Manifest | null>} */
  const parsedManifests = new Map();
  /** @param {string} dir */
  const manifest = dir => {
    const cached = parsedManifests.get(dir);
    if (cached !== undefined) return cached;
    const text = read(posix.join(dir, 'package.json'));
    /** @type {Manifest | null} */
    const parsed = text === '' ? null : JSON.parse(text);
    parsedManifests.set(dir, parsed);
    return parsed;
  };
  const patterns = workspacePatterns(read('pnpm-workspace.yaml'));
  /** @type {Set<string>} */
  const workspaces = new Set();
  const manifests = [];
  for (const [path, { oid }] of paths) {
    if (posix.basename(path) !== 'package.json') continue;
    const dir = posix.dirname(path);
    if (
      dir !== '.' &&
      (!patterns.some(p => !p.startsWith('!') && posix.matchesGlob(dir, p)) ||
        patterns.some(
          p => p.startsWith('!') && posix.matchesGlob(dir, p.slice(1)),
        ))
    )
      continue;
    workspaces.add(dir);
    manifests.push({ path, oid });
  }
  // A single batch reads every manifest from this revision. Blob sizes are bytes.
  if (manifests.length > 0) {
    const blobs = runGit(['cat-file', '--batch'], {
      input: manifests.map(m => m.oid).join('\n') + '\n',
      encoding: null,
    });
    let offset = 0;
    for (const { path, oid } of manifests) {
      const start = blobs.indexOf(10, offset) + 1;
      const [object, type, length] = blobs
        .toString('ascii', offset, start - 1)
        .split(' ');
      if (object !== oid || type !== 'blob')
        throw new Error(`无法读取 ${rev}:${path}`);
      const size = Number(length);
      cache.set(path, blobs.toString('utf8', start, start + size));
      offset = start + size + 1;
    }
  }
  /** @param {string} dir */
  const published = dir =>
    dir !== '.' && workspaces.has(dir) && manifest(dir)?.private !== true;
  return { rev, paths, read, manifest, published, workspaces };
}

const diffFlags = [
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-commit-id',
  '-r',
];
/**
 * @param {Tree} base
 * @param {Tree} head
 * @returns {ChangedFile[]}
 */
export function changes(base, head) {
  return git(
    'diff-tree',
    ...diffFlags,
    '--numstat',
    '-z',
    base.rev,
    head.rev,
    '--',
  )
    .split('\0')
    .filter(Boolean)
    .map(record => {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
      if (match?.[3] === undefined)
        throw new TypeError(`无法解析 diff-tree：${record}`);
      const [, plus, minus, path] = match;
      return {
        path,
        status: !base.paths.has(path) ? 'A' : !head.paths.has(path) ? 'D' : 'M',
        added: Number(plus) || 0,
        removed: Number(minus) || 0,
        binary: plus === '-',
      };
    });
}

/**
 * @param {Tree} base
 * @param {Tree} head
 * @param {string} path
 */
export function hunks(base, head, path) {
  const patch = git(
    'diff-tree',
    ...diffFlags,
    '-p',
    '-U0',
    base.rev,
    head.rev,
    '--',
    path,
  );
  /** @type {HunkRanges} */
  const ranges = { before: [], after: [] };
  /** @type {[keyof HunkRanges, number][]} */
  const sides = [
    ['before', 1],
    ['after', 3],
  ];
  for (const m of patch.matchAll(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
  )) {
    for (const [side, i] of sides) {
      const count = Number(m[i + 1] ?? 1);
      if (count > 0)
        ranges[side].push([Number(m[i]), Number(m[i]) + count - 1]);
    }
  }
  return ranges;
}
