#!/usr/bin/env node
// dependency-audit — repo-wide dependency health report for Modern.js maintainers.
//
// Default behavior:
//   node scripts/audit.mjs
// If run from this skill directory, the script walks up to the Modern.js repo root.
//
// Report perspectives:
//   1) Maintainer: whole monorepo dependency health, installed size, install timing hook.
//   2) Modern user app: generated app fixture with an independent install.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(m => `node:${m}`),
]);
const SRC_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const SRC_EXT_SET = new Set(SRC_EXT);
const SKIP_DIR = new Set([
  'node_modules',
  'dist',
  'dist-ssg',
  'coverage',
  '.git',
  '.agents',
  '.nx',
  '.output',
  '.turbo',
  '.vercel',
  '.wireit',
  'compiled',
  'doc_build',
  'doc_output',
]);
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

/** @param {string[]} argv */
function parseArgs(argv) {
  const rest = argv.slice(2);
  const json = rest.includes('--json');
  const failOnFindings = rest.includes('--fail-on-findings');
  const measureInstall = rest.includes('--measure-install');
  const skipUserAppInstall = rest.includes('--skip-user-app-install');
  const keepUserAppFixture = rest.includes('--keep-user-app-fixture');
  const measureUserApp = !skipUserAppInstall;
  const topArg = rest.find(arg => arg.startsWith('--top='));
  const userAppArg = rest.find(arg => arg.startsWith('--user-app='));
  const dir = rest.find(arg => !arg.startsWith('--'));

  const rootValue = userAppArg?.split('=')[1];
  return {
    dir: resolveDefaultDir(dir),
    failOnFindings,
    json,
    keepUserAppFixture,
    measureInstall,
    measureUserApp,
    top: topArg !== undefined ? Number(topArg.split('=')[1]) : 20,
    userAppDir: rootValue === undefined ? null : path.resolve(rootValue),
  };
}

/** @param {string | undefined} dir */
function resolveDefaultDir(dir) {
  if (dir !== undefined && dir !== '') {
    return path.resolve(dir);
  }

  let cur = process.cwd();
  for (;;) {
    if (
      fs.existsSync(path.join(cur, 'pnpm-workspace.yaml')) ||
      fs.existsSync(path.join(cur, 'package.json'))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return process.cwd();
    cur = parent;
  }
}

/**
 * @typedef {{name?: string, version?: string, dependencies?: Record<string, string>, devDependencies?: Record<string, string>, peerDependencies?: Record<string, string>, optionalDependencies?: Record<string, string>}} Manifest
 * @typedef {ReturnType<typeof parseArgs>} Options
 * @typedef {{measured: false, command: string} | ReturnType<typeof measureInstall>} InstallTime
 */

/**
 * @param {string} file
 * @returns {Manifest}
 */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

/** @param {string} dir */
function hasPackageJson(dir) {
  return fs.existsSync(path.join(dir, 'package.json'));
}

/** @param {string} dir */
function isMonorepoRoot(dir) {
  return fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'));
}

/**
 * @param {string} dir
 * @param {string} [root]
 * @param {string[]} [files]
 */
function walkSourceFiles(dir, root = dir, files = []) {
  if (!fs.existsSync(dir)) return files;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR.has(entry.name)) continue;
      if (fullPath !== root && hasPackageJson(fullPath)) continue;
      walkSourceFiles(fullPath, root, files);
    } else if (SRC_EXT_SET.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * @param {string} dir
 * @param {string[]} [packageDirs]
 */
function findPackageDirs(dir, packageDirs = []) {
  if (!fs.existsSync(dir)) return packageDirs;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (!entry.isDirectory() || SKIP_DIR.has(entry.name)) continue;

    if (hasPackageJson(fullPath)) {
      packageDirs.push(fullPath);
    }
    findPackageDirs(fullPath, packageDirs);
  }

  return packageDirs;
}

// 从源码里抽出所有 import/require/export-from/dynamic-import 的 specifier。
/** @param {string} code */
function extractSpecifiers(code) {
  /** @type {Set<string>} */
  const specs = new Set();
  const patterns = [
    /\bimport\s+[^'"]*?from\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"]*?from\s*['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(code)) !== null) {
      if (match[1] !== undefined) specs.add(match[1]);
    }
  }
  return specs;
}

/** @param {string} spec */
function toPackageName(spec) {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) {
    return null;
  }
  if (/[\s${}]/.test(spec)) return null;
  const parts = spec.split('/');
  if (parts[0] === undefined || BUILTINS.has(spec) || BUILTINS.has(parts[0])) {
    return null;
  }
  const name = spec.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
  return PACKAGE_NAME_RE.test(name) ? name : null;
}

/**
 * @param {string} fromFile
 * @param {string} spec
 */
function resolveRelative(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [];
  if (SRC_EXT_SET.has(path.extname(base))) candidates.push(base);
  for (const ext of SRC_EXT) candidates.push(base + ext);
  for (const ext of SRC_EXT) candidates.push(path.join(base, `index${ext}`));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

/** @param {Map<string, Set<string>>} graph */
function findCycles(graph) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  /** @type {Map<string, number>} */
  const state = new Map();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[][]} */
  const cycles = [];
  const seen = new Set();

  /** @param {string} node */
  function dfs(node) {
    state.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? WHITE;
      if (nextState === WHITE) {
        dfs(next);
      } else if (nextState === GRAY) {
        const index = stack.indexOf(next);
        if (index !== -1) {
          const cycle = stack.slice(index);
          const key = [...cycle].sort().join('|');
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(cycle);
          }
        }
      }
    }
    stack.pop();
    state.set(node, BLACK);
  }

  for (const node of graph.keys()) {
    if ((state.get(node) ?? WHITE) === WHITE) dfs(node);
  }

  return cycles;
}

/** @param {Manifest} pkg */
function getDeclared(pkg) {
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
}

/** @param {string} dir */
function auditPackage(dir) {
  const pkgPath = path.join(dir, 'package.json');
  const pkg = readJson(pkgPath);
  const declared = getDeclared(pkg);
  const files = walkSourceFiles(dir);
  /** @type {Map<string, Set<string>>} */
  const usage = new Map();
  /** @type {Map<string, Set<string>>} */
  const graph = new Map();

  for (const file of files) {
    const code = fs.readFileSync(file, 'utf-8');
    /** @type {Set<string>} */
    const edges = new Set();

    for (const spec of extractSpecifiers(code)) {
      if (spec.startsWith('.')) {
        const target = resolveRelative(file, spec);
        if (target !== null) edges.add(target);
        continue;
      }

      const name = toPackageName(spec);
      if (name === null) continue;
      const usedIn = usage.get(name) ?? new Set();
      usedIn.add(path.relative(dir, file));
      usage.set(name, usedIn);
    }

    graph.set(file, edges);
  }

  const phantom = [...usage]
    .filter(([name]) => !declared.has(name) && name !== pkg.name)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, files]) => ({ package: name, usedIn: [...files].sort() }));

  const circular = findCycles(graph).map(cycle =>
    cycle.map(file => path.relative(dir, file)),
  );

  return {
    dir,
    name:
      typeof pkg.name !== 'string' || pkg.name === ''
        ? path.basename(dir)
        : pkg.name,
    declaredCount: declared.size,
    sourceFiles: files.length,
    phantom,
    circular,
  };
}

/** @param {string} dir */
function findLockfile(dir) {
  let cur = dir;
  for (;;) {
    const lockfile = path.join(cur, 'pnpm-lock.yaml');
    if (fs.existsSync(lockfile)) return lockfile;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** @param {string} lockPath */
function findDuplicateVersions(lockPath) {
  const text = fs.readFileSync(lockPath, 'utf-8');
  /** @type {Map<string, Set<string>>} */
  const versions = new Map();
  const re = /^\s+'?((?:@[^@/\s]+\/)?[^@/\s']+)@(\d+\.\d+\.\d+[^':\s(]*)'?:/gm;
  let match;

  while ((match = re.exec(text)) !== null) {
    const [, name, version] = match;
    if (name === undefined || version === undefined) continue;
    const found = versions.get(name) ?? new Set();
    found.add(version);
    versions.set(name, found);
  }

  return [...versions.entries()]
    .filter(([, packageVersions]) => packageVersions.size > 1)
    .map(([name, packageVersions]) => ({
      package: name,
      versions: [...packageVersions].sort(),
    }))
    .sort((a, b) => b.versions.length - a.versions.length);
}

/** @param {string} dir */
function findInstallRoot(dir, climb = true) {
  if (!climb) {
    return fs.existsSync(path.join(dir, 'node_modules')) ? dir : null;
  }

  let cur = dir;
  let fallback = null;
  for (;;) {
    const nodeModules = path.join(cur, 'node_modules');
    if (fs.existsSync(path.join(nodeModules, '.pnpm'))) return cur;
    if (fallback === null && fs.existsSync(nodeModules)) fallback = cur;
    const parent = path.dirname(cur);
    if (parent === cur) return fallback;
    cur = parent;
  }
}

/** @param {string} p */
function dirSize(p) {
  let stat;
  try {
    stat = fs.lstatSync(p);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;

  let total = 0;
  for (const entry of fs.readdirSync(p)) {
    total += dirSize(path.join(p, entry));
  }
  return total;
}

/** @param {string} entry */
function parseStoreEntry(entry) {
  const cleaned = entry.replace(/[(_].*$/, '');
  if (cleaned.startsWith('@')) {
    const at = cleaned.indexOf('@', 1);
    if (at === -1) return null;
    return {
      name: cleaned.slice(0, at).replace('+', '/'),
      version: cleaned.slice(at + 1),
    };
  }
  const at = cleaned.indexOf('@');
  if (at <= 0) return null;
  return { name: cleaned.slice(0, at), version: cleaned.slice(at + 1) };
}

/** @param {string} dir */
function measureInstalled(dir) {
  const nodeModules = path.join(dir, 'node_modules');
  if (!fs.existsSync(nodeModules)) return null;

  const store = path.join(nodeModules, '.pnpm');
  /** @type {Map<string, number>} */
  const sizes = new Map();

  if (fs.existsSync(store)) {
    for (const entry of fs.readdirSync(store)) {
      const parsed = parseStoreEntry(entry);
      if (parsed === null) continue;
      const packageDir = path.join(
        store,
        entry,
        'node_modules',
        ...parsed.name.split('/'),
      );
      if (!fs.existsSync(packageDir)) continue;
      sizes.set(
        parsed.name,
        (sizes.get(parsed.name) ?? 0) + dirSize(packageDir),
      );
    }
  } else {
    for (const entry of fs.readdirSync(nodeModules)) {
      if (entry.startsWith('.')) continue;
      const entryPath = path.join(nodeModules, entry);
      if (entry.startsWith('@')) {
        for (const scoped of fs.readdirSync(entryPath)) {
          sizes.set(
            `${entry}/${scoped}`,
            dirSize(path.join(entryPath, scoped)),
          );
        }
      } else {
        sizes.set(entry, dirSize(entryPath));
      }
    }
  }

  return sizes;
}

/**
 * @param {string} dir
 * @param {number} top
 */
function installedSizeReport(dir, top, climb = true) {
  const installRoot = findInstallRoot(dir, climb);
  const installed = installRoot !== null ? measureInstalled(installRoot) : null;

  if (installed === null) {
    return {
      installPresent: false,
      installRoot: null,
      totalBytes: null,
      largest: [],
    };
  }

  const entries = [...installed.entries()].sort((a, b) => b[1] - a[1]);
  return {
    installPresent: true,
    installRoot,
    totalBytes: entries.reduce((sum, [, bytes]) => sum + bytes, 0),
    largest: entries.slice(0, top).map(([name, bytes]) => ({ name, bytes })),
    byPackage: Object.fromEntries(installed),
  };
}

/**
 * @param {Manifest[]} manifests
 * @param {Record<string, number> | undefined} installedByPackage
 */
function directDependencySize(manifests, installedByPackage) {
  if (installedByPackage === undefined) return [];
  /** @type {Set<string>} */
  const wanted = new Set();

  for (const manifest of manifests) {
    for (const name of Object.keys(manifest.dependencies ?? {}))
      wanted.add(name);
    for (const name of Object.keys(manifest.devDependencies ?? {})) {
      wanted.add(name);
    }
    for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
      wanted.add(name);
    }
  }

  return [...wanted]
    .map(name => ({ name, bytes: installedByPackage[name] ?? 0 }))
    .sort((a, b) => b.bytes - a.bytes);
}

/** @param {string} repoRoot */
function workspaceVersions(repoRoot) {
  /** @type {Map<string, string>} */
  const versions = new Map();
  for (const dir of [repoRoot, ...findPackageDirs(repoRoot)]) {
    const packageJson = path.join(dir, 'package.json');
    if (!fs.existsSync(packageJson)) continue;
    const pkg = readJson(packageJson);
    if (
      typeof pkg.name === 'string' &&
      pkg.name !== '' &&
      typeof pkg.version === 'string' &&
      pkg.version !== ''
    ) {
      versions.set(pkg.name, pkg.version);
    }
  }
  return versions;
}

/**
 * @param {string} content
 * @param {Map<string, string>} versions
 */
function renderTemplate(content, versions) {
  const modernVersion = versions.get('@modern-js/runtime') ?? 'latest';
  return content
    .replace(/{{packageName}}/g, 'modern-user-app')
    .replace(/{{version}}/g, modernVersion)
    .replace(/{{#unless isSubproject}}/g, '')
    .replace(/{{\/unless}}/g, '');
}

/**
 * @param {string} src
 * @param {string} dest
 * @param {Map<string, string>} versions
 */
function copyRenderedTemplate(src, dest, versions) {
  fs.mkdirSync(dest, { recursive: true });

  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const sourcePath = path.join(src, entry.name);
    const outputName = entry.name.endsWith('.handlebars')
      ? entry.name.slice(0, -'.handlebars'.length)
      : entry.name;
    const destPath = path.join(dest, outputName);

    if (entry.isDirectory()) {
      copyRenderedTemplate(sourcePath, destPath, versions);
      continue;
    }

    if (entry.isFile()) {
      fs.writeFileSync(
        destPath,
        renderTemplate(fs.readFileSync(sourcePath, 'utf-8'), versions),
      );
    }
  }
}

/**
 * @param {string} repoRoot
 * @param {boolean} keepFixture
 */
function prepareGeneratedUserApp(repoRoot, keepFixture) {
  const templateDir = path.join(repoRoot, 'packages/toolkit/create/template');
  const appDir = path.join(
    repoRoot,
    keepFixture
      ? `.agents/runs/dependency-audit/user-app-fixture-${process.pid}`
      : '.agents/runs/dependency-audit/user-app-fixture',
  );

  fs.rmSync(appDir, { recursive: true, force: true });
  copyRenderedTemplate(templateDir, appDir, workspaceVersions(repoRoot));
  fs.writeFileSync(
    path.join(appDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n',
  );
  return appDir;
}

/** @param {string} cwd */
function measureInstall(cwd) {
  const startedAt = Date.now();
  const result = spawnSync('pnpm', ['install', '--ignore-scripts'], {
    cwd,
    encoding: 'utf-8',
    maxBuffer: 1024 * 1024 * 20,
  });
  const elapsedMs = Date.now() - startedAt;

  return {
    measured: /** @type {const} */ (true),
    command: 'pnpm install --ignore-scripts',
    exitCode: result.status,
    elapsedMs,
    realSeconds: elapsedMs / 1000,
    error: result.error !== undefined ? result.error.message : null,
  };
}

/** @param {ReturnType<typeof auditPackage>[]} reports */
function aggregatePackageReports(reports) {
  return {
    packageCount: reports.length,
    sourceFiles: reports.reduce((sum, report) => sum + report.sourceFiles, 0),
    phantomPackages: reports
      .filter(report => report.phantom.length > 0)
      .map(report => ({
        package: report.name,
        dir: report.dir,
        phantom: report.phantom,
      })),
    circularPackages: reports
      .filter(report => report.circular.length > 0)
      .map(report => ({
        package: report.name,
        dir: report.dir,
        circular: report.circular,
      })),
  };
}

/** @param {string} repoRoot */
function measureInstallTime(repoRoot) {
  const startedAt = Date.now();
  const result = spawnSync('pnpm', ['install', '--frozen-lockfile'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    maxBuffer: 1024 * 1024 * 20,
  });
  const elapsedMs = Date.now() - startedAt;

  return {
    measured: /** @type {const} */ (true),
    command: 'pnpm install --frozen-lockfile',
    exitCode: result.status,
    elapsedMs,
    realSeconds: elapsedMs / 1000,
    error: result.error !== undefined ? result.error.message : null,
  };
}

/**
 * @param {InstallTime} installTime
 * @param {ReturnType<typeof installedSizeReport>} installSize
 */
function validateInstallResult(installTime, installSize) {
  if (installTime.measured === false) return installTime;

  const errors = [];
  if (installTime.error !== null && installTime.error !== '')
    errors.push(installTime.error);
  if (installTime.exitCode !== 0) {
    errors.push(`install exited with code ${installTime.exitCode}`);
  }
  if (!installSize.installPresent) {
    errors.push('install did not create fixture node_modules');
  }

  return {
    ...installTime,
    error: errors.length > 0 ? errors.join('; ') : null,
    successful: errors.length === 0,
  };
}

/**
 * @param {string} root
 * @param {string} installRoot
 */
function relativeInstallRoot(root, installRoot) {
  const relative = path.relative(root, installRoot);
  return relative === '' ? '.' : relative;
}

/**
 * @param {string} repoRoot
 * @param {Options} options
 */
function buildUserAppReport(repoRoot, options) {
  const appDir =
    options.userAppDir ??
    prepareGeneratedUserApp(repoRoot, options.keepUserAppFixture);
  const appAudit = auditPackage(appDir);
  const lockfile = path.join(appDir, 'pnpm-lock.yaml');
  const installTime = options.measureUserApp
    ? measureInstall(appDir)
    : {
        measured: /** @type {const} */ (false),
        command: 'node .agents/skills/dependency-audit/scripts/audit.mjs',
      };
  const appSize = installedSizeReport(appDir, options.top, false);
  const validatedInstallTime = validateInstallResult(installTime, appSize);
  const manifest = readJson(path.join(appDir, 'package.json'));

  return {
    fixtureDir: path.relative(repoRoot, appDir),
    generated: options.userAppDir === null,
    fixtureRetention:
      options.userAppDir !== null
        ? 'provided'
        : options.keepUserAppFixture
          ? 'kept'
          : 'reused',
    workspaceIsolation:
      options.userAppDir !== null ? 'provided' : 'local-pnpm-workspace',
    manifestSource: path.relative(repoRoot, path.join(appDir, 'package.json')),
    app: {
      packageCount: 1,
      sourceFiles: appAudit.sourceFiles,
      phantomPackages:
        appAudit.phantom.length > 0
          ? [
              {
                package: appAudit.name,
                dir: appAudit.dir,
                phantom: appAudit.phantom,
              },
            ]
          : [],
      circularPackages:
        appAudit.circular.length > 0
          ? [
              {
                package: appAudit.name,
                dir: appAudit.dir,
                circular: appAudit.circular,
              },
            ]
          : [],
    },
    duplicateVersions: fs.existsSync(lockfile)
      ? findDuplicateVersions(lockfile)
      : [],
    installTime: validatedInstallTime,
    installSize: {
      installPresent: appSize.installPresent,
      installRoot:
        appSize.installRoot !== null
          ? relativeInstallRoot(repoRoot, appSize.installRoot)
          : null,
      totalBytes: appSize.totalBytes,
      largest: appSize.largest,
    },
    declaredDirectDependencySizeSource:
      appSize.byPackage !== undefined
        ? 'user-app-install'
        : 'user-app-install-unavailable',
    declaredDirectDependencySize: directDependencySize(
      [manifest],
      appSize.byPackage,
    ).slice(0, options.top),
  };
}

/** @param {Options} options */
function buildRepositoryReport(options) {
  const repoRoot = options.dir;
  const packageDirs = [
    repoRoot,
    ...findPackageDirs(repoRoot).filter(dir => dir !== repoRoot),
  ];
  const packageReports = packageDirs.map(dir => auditPackage(dir));
  const maintainer = aggregatePackageReports(packageReports);
  const lockfile = findLockfile(repoRoot);
  const size = installedSizeReport(repoRoot, options.top);
  const user = buildUserAppReport(repoRoot, options);

  return {
    target: repoRoot,
    mode: /** @type {const} */ ('modernjs-monorepo'),
    generatedAt: new Date().toISOString(),
    maintainer: {
      ...maintainer,
      lockfile: lockfile !== null ? path.relative(repoRoot, lockfile) : null,
      duplicateVersions:
        lockfile !== null ? findDuplicateVersions(lockfile) : [],
      installSize: {
        installPresent: size.installPresent,
        installRoot:
          size.installRoot !== null
            ? relativeInstallRoot(repoRoot, size.installRoot)
            : null,
        totalBytes: size.totalBytes,
        largest: size.largest,
      },
      installTime: options.measureInstall
        ? measureInstallTime(repoRoot)
        : {
            measured: /** @type {const} */ (false),
            command:
              'node .agents/skills/dependency-audit/scripts/audit.mjs --measure-install',
          },
    },
    userApp: user,
  };
}

/** @param {Options} options */
function buildPackageReport(options) {
  const packageReport = auditPackage(options.dir);
  const lockfile = findLockfile(options.dir);
  const size = installedSizeReport(options.dir, options.top);

  return {
    target: options.dir,
    mode: /** @type {const} */ ('package'),
    generatedAt: new Date().toISOString(),
    package: packageReport,
    duplicateVersions: lockfile !== null ? findDuplicateVersions(lockfile) : [],
    lockfile: lockfile !== null ? path.relative(options.dir, lockfile) : null,
    installSize: {
      installPresent: size.installPresent,
      installRoot:
        size.installRoot !== null
          ? relativeInstallRoot(options.dir, size.installRoot)
          : null,
      totalBytes: size.totalBytes,
      largest: size.largest,
    },
  };
}

/** @param {number | null | undefined} bytes */
const mb = bytes =>
  bytes === null || bytes === undefined
    ? 'N/A'
    : `${(bytes / 1024 / 1024).toFixed(2)} MB`;

/**
 * @param {string} title
 * @param {ReturnType<typeof aggregatePackageReports>} aggregate
 * @param {string} rootDir
 */
function printIssueSummary(title, aggregate, rootDir) {
  console.log(`\n## ${title}`);
  console.log(
    `- packages: ${aggregate.packageCount}, source files: ${aggregate.sourceFiles}`,
  );
  console.log(
    `- phantom dependency packages: ${aggregate.phantomPackages.length}`,
  );
  console.log(
    `- circular dependency packages: ${aggregate.circularPackages.length}`,
  );

  for (const item of aggregate.phantomPackages.slice(0, 10)) {
    console.log(
      `  - ${item.package} (${path.relative(rootDir, item.dir)}): ${item.phantom
        .map(dep => dep.package)
        .slice(0, 8)
        .join(', ')}`,
    );
  }
  if (aggregate.phantomPackages.length > 10) {
    console.log(`  ...(+${aggregate.phantomPackages.length - 10} packages)`);
  }

  for (const item of aggregate.circularPackages.slice(0, 5)) {
    console.log(
      `  - ${item.package} (${path.relative(rootDir, item.dir)}): ${
        item.circular.length
      } cycles`,
    );
  }
  if (aggregate.circularPackages.length > 5) {
    console.log(`  ...(+${aggregate.circularPackages.length - 5} packages)`);
  }
}

/**
 * @param {ReturnType<typeof buildRepositoryReport>} report
 * @param {number} top
 */
function printRepositoryReport(report, top) {
  console.log('# dependency-audit report');
  console.log(`target: ${report.target}`);

  printIssueSummary(
    'Maintainer / whole repository',
    report.maintainer,
    report.target,
  );

  console.log(
    `- duplicate lockfile packages: ${report.maintainer.duplicateVersions.length}`,
  );
  for (const duplicate of report.maintainer.duplicateVersions.slice(0, 10)) {
    console.log(`  - ${duplicate.package}: ${duplicate.versions.join(', ')}`);
  }
  if (report.maintainer.duplicateVersions.length > 10) {
    console.log(
      `  ...(+${report.maintainer.duplicateVersions.length - 10} more)`,
    );
  }

  console.log(
    `- installed size: ${mb(report.maintainer.installSize.totalBytes)} (install root: ${
      report.maintainer.installSize.installRoot ?? 'not found'
    })`,
  );
  for (const item of report.maintainer.installSize.largest.slice(0, top)) {
    console.log(`  - ${item.name}: ${mb(item.bytes)}`);
  }
  console.log(
    `- install time: ${
      report.maintainer.installTime.measured === false
        ? `not measured; run ${report.maintainer.installTime.command}`
        : `${report.maintainer.installTime.realSeconds ?? 'unknown'}s (exit ${report.maintainer.installTime.exitCode})`
    }`,
  );

  printIssueSummary(
    'Modern user app perspective',
    report.userApp.app,
    report.target,
  );
  console.log(
    `- fixture: ${report.userApp.fixtureDir} (${
      report.userApp.generated ? 'generated from create template' : 'provided'
    })`,
  );
  console.log(
    `- duplicate lockfile packages: ${report.userApp.duplicateVersions.length}`,
  );
  console.log(
    `- installed size: ${mb(report.userApp.installSize.totalBytes)} (install root: ${
      report.userApp.installSize.installRoot ?? 'not found'
    })`,
  );
  for (const item of report.userApp.installSize.largest.slice(0, top)) {
    console.log(`  - ${item.name}: ${mb(item.bytes)}`);
  }
  console.log(
    `- install time: ${
      report.userApp.installTime.measured === false
        ? `not measured; run ${report.userApp.installTime.command}`
        : `${report.userApp.installTime.realSeconds ?? 'unknown'}s (exit ${report.userApp.installTime.exitCode})`
    }`,
  );
  console.log(`- manifest: ${report.userApp.manifestSource}`);
  console.log(
    `- declared direct dependency installed size (${report.userApp.declaredDirectDependencySizeSource}):`,
  );
  for (const item of report.userApp.declaredDirectDependencySize.slice(
    0,
    top,
  )) {
    console.log(`  - ${item.name}: ${mb(item.bytes)}`);
  }

  console.log(
    '\nNotes: phantom/cycle detection is static analysis. User app install is measured by default; use --skip-user-app-install to skip it. Use --measure-install only when you intentionally want to run pnpm install timing for the repository root too.',
  );
}

/**
 * @param {ReturnType<typeof buildPackageReport>} report
 * @param {number} top
 */
function printPackageReport(report, top) {
  console.log(`# dependency-audit package report: ${report.package.name}`);
  console.log(`target: ${report.target}`);
  console.log(`source files: ${report.package.sourceFiles}`);
  console.log(`phantom dependencies: ${report.package.phantom.length}`);
  console.log(`circular dependencies: ${report.package.circular.length}`);
  console.log(
    `duplicate lockfile packages: ${report.duplicateVersions.length}`,
  );
  console.log(`installed size: ${mb(report.installSize.totalBytes)}`);

  for (const item of report.installSize.largest.slice(0, top)) {
    console.log(`  - ${item.name}: ${mb(item.bytes)}`);
  }
}

/** @param {InstallTime} installTime */
function hasInstallFailure(installTime) {
  return (
    installTime.measured !== false &&
    (installTime.exitCode !== 0 || Boolean(installTime.error))
  );
}

/** @param {ReturnType<typeof buildRepositoryReport> | ReturnType<typeof buildPackageReport>} report */
function hasFindings(report) {
  if (report.mode === 'modernjs-monorepo') {
    return (
      report.maintainer.phantomPackages.length > 0 ||
      report.maintainer.circularPackages.length > 0 ||
      report.maintainer.duplicateVersions.length > 0 ||
      hasInstallFailure(report.maintainer.installTime) ||
      report.userApp.app.phantomPackages.length > 0 ||
      report.userApp.app.circularPackages.length > 0 ||
      report.userApp.duplicateVersions.length > 0 ||
      hasInstallFailure(report.userApp.installTime)
    );
  }

  return (
    report.package.phantom.length > 0 ||
    report.package.circular.length > 0 ||
    report.duplicateVersions.length > 0
  );
}

function main() {
  const options = parseArgs(process.argv);
  const repoMode = isMonorepoRoot(options.dir);
  const report = repoMode
    ? buildRepositoryReport(options)
    : buildPackageReport(options);

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.mode === 'modernjs-monorepo') {
    printRepositoryReport(report, options.top);
  } else {
    printPackageReport(report, options.top);
  }

  process.exit(options.failOnFindings && hasFindings(report) ? 1 : 0);
}

main();
