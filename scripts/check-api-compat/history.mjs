import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { packageMatcher } from './workspace.mjs';

/**
 * @param {string} root
 * @param {...string} args
 */
export function git(root, ...args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
}

/** @type {Map<string, string>} */
const blobs = new Map();

/** @typedef {ReturnType<typeof revision>} Tree */

// Batch only previously unseen blobs. Most consecutive commits share their entire tree.
/**
 * @param {string} root
 * @param {string} ref
 */
export function revision(root, ref) {
  const sha = git(
    root,
    'rev-parse',
    '--verify',
    '--end-of-options',
    ref + '^{commit}',
  ).trim();
  /** @type {Map<string, string>} */
  const files = new Map();
  /** @type {Set<string>} */
  const directories = new Set();
  for (const row of git(
    root,
    'ls-tree',
    '-rz',
    sha,
    '--',
    'packages',
    'scripts/rslib',
    'pnpm-workspace.yaml',
    'tsconfig.json',
  ).split('\0')) {
    if (row === '') continue;
    const [meta, path] = row.split('\t');
    if (meta === undefined || path === undefined) continue;
    if (!/\.(?:[cm]?[jt]sx?|json|yaml)$/.test(path)) continue;
    const file = resolve(root, path);
    const id = meta.split(' ')[2];
    if (id === undefined) throw new Error(`Missing blob id for ${path}`);
    files.set(file, id);
    for (let dir = dirname(file); !directories.has(dir); dir = dirname(dir))
      directories.add(dir);
  }
  const missing = [...new Set(files.values())].filter(id => !blobs.has(id));
  if (missing.length > 0) {
    const batch = execFileSync('git', ['cat-file', '--batch'], {
      cwd: root,
      input: missing.join('\n') + '\n',
      maxBuffer: 128 * 1024 * 1024,
    });
    let pos = 0;
    for (const id of missing) {
      const end = batch.indexOf(10, pos);
      const size = Number(batch.toString('ascii', pos, end).split(' ')[2]);
      blobs.set(id, batch.toString('utf8', end + 1, end + 1 + size));
      pos = end + 2 + size;
    }
  }
  /** @param {string} file */
  const read = file => {
    const id = files.get(file);
    return id === undefined ? undefined : blobs.get(id);
  };
  /** @param {string} file */
  const required = file => {
    const text = read(file);
    if (text === undefined) throw new TypeError(`Missing ${file} at ${sha}`);
    return text;
  };
  const matches = packageMatcher(
    required(resolve(root, 'pnpm-workspace.yaml')),
  );
  /** @type {import('./workspace.mjs').WorkspacePackage[]} */
  const packages = [];
  for (const file of files.keys()) {
    if (!file.endsWith('/package.json')) continue;
    const directory = dirname(file);
    const path = directory.slice(root.length + 1);
    if (!matches(path)) continue;
    packages.push({ path, directory, manifest: JSON.parse(required(file)) });
  }
  return { sha, packages, read, files, directories };
}
