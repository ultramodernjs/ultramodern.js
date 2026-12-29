#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from '@babel/parser';
import { resolveDeployOutputDirectory } from '@modern-js/app-tools-extensions/deploy-output/target';
import { yaml } from '@modern-js/utils';
import { execaSync } from '@modern-js/utils/execa';
import { transformSync } from 'esbuild';
import { readWorkspacePackageSource } from '../../dist/esm-node/ultramodern-tooling/config/metadata.js';
import { parseUltramodernReleaseCohort } from '../../dist/esm-node/ultramodern-release-cohort.js';

/**
 * @typedef {string | string[]} PlatformField
 * @typedef {{name?: string, version?: string, private?: boolean, scripts?: {serve?: string}, dependencies?: Record<string, string>, optionalDependencies?: Record<string, string>, os?: PlatformField, cpu?: PlatformField, exports?: unknown}} PackageJson
 */
/** @type {('dependencies' | 'optionalDependencies')[]} */
const dependencySections = ['dependencies', 'optionalDependencies'];
const workspaceRoot = path.resolve(
  process.env['ULTRAMODERN_WORKSPACE_ROOT'] ?? process.cwd(),
);
const { values: args } = parseArgs({
  strict: true,
  options: {
    app: { type: 'string' },
    package: { type: 'string' },
    'package-dir': { type: 'string' },
    'finalize-only': { type: 'boolean', default: false },
    'runtime-dir': { type: 'string' },
  },
});

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`[ultramodern:zerops] ${message}`);
  process.exit(1);
}

/** @param {'app' | 'package' | 'package-dir' | 'runtime-dir'} name */
function readFlag(name) {
  const value = args[name];
  if (value !== undefined && (value === '' || value.startsWith('--'))) {
    fail(`--${name} requires a value`);
  }

  return value;
}

/**
 * @param {string} label
 * @param {string} value
 */
function assertRelativePath(label, value) {
  if (
    value === '' ||
    path.isAbsolute(value) ||
    value.split(/[\\/]/u).includes('..')
  ) {
    fail(`${label} must be a workspace-relative path`);
  }
}

/**
 * @param {string} label
 * @param {string} targetPath
 */
function assertInsideWorkspace(label, targetPath) {
  const relativePath = path.relative(workspaceRoot, targetPath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    fail(`${label} resolved outside the workspace`);
  }
  let existing = targetPath;
  while (!fs.existsSync(existing)) {
    existing = path.dirname(existing);
  }
  const realRelative = path.relative(
    fs.realpathSync(workspaceRoot),
    fs.realpathSync(existing),
  );
  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
    fail(`${label} resolved outside the workspace through a symlink`);
  }
}

/**
 * @param {string} filePath
 * @returns {PackageJson}
 */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

/**
 * @param {string} filePath
 * @param {unknown} value
 */
function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

/**
 * @param {string} command
 * @param {string[]} commandArgs
 * @param {{cwd?: string}} options
 */
function run(command, commandArgs, options = {}) {
  const result = execaSync(command, commandArgs, {
    cwd: options.cwd ?? workspaceRoot,
    env: {
      ...process.env,
      MODERNJS_DEPLOY: 'node',
    },
    stdio: 'inherit',
    reject: false,
  });

  if (result.failed && result.exitCode === undefined) {
    fail(result.shortMessage ?? result.message ?? `${command} failed`);
  }

  if (result.exitCode !== 0) {
    process.exit(result.exitCode ?? 1);
  }
}

const sourceSnapshotSkipSegments = new Set([
  '.git',
  '.output',
  '.zerops',
  'dist',
  'dist-cloudflare',
  'node_modules',
  'repos',
]);

/** @param {string} relativePath */
function shouldSnapshotSourcePath(relativePath) {
  return !relativePath
    .split(path.sep)
    .some((segment) => sourceSnapshotSkipSegments.has(segment));
}

function listWorkspaceSourceFiles() {
  const files = [];
  const queue = [workspaceRoot];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      const relativePath = path.relative(workspaceRoot, absolute);
      if (!shouldSnapshotSourcePath(relativePath)) {
        continue;
      }
      if (entry.isDirectory()) {
        queue.push(absolute);
      } else if (entry.isFile()) {
        files.push(relativePath);
      }
    }
  }
  return files.sort();
}

function snapshotWorkspaceSourceFiles() {
  return new Map(
    listWorkspaceSourceFiles().map((relativePath) => [
      relativePath,
      fs.readFileSync(path.join(workspaceRoot, relativePath)),
    ]),
  );
}

/** @param {Map<string, Buffer>} snapshot */
function restoreWorkspaceSourceFiles(snapshot) {
  for (const relativePath of listWorkspaceSourceFiles()) {
    if (!snapshot.has(relativePath)) {
      fs.rmSync(path.join(workspaceRoot, relativePath), { force: true });
    }
  }
  for (const [relativePath, content] of snapshot) {
    const absolute = path.join(workspaceRoot, relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    if (
      !fs.existsSync(absolute) ||
      !fs.readFileSync(absolute).equals(content)
    ) {
      fs.writeFileSync(absolute, content);
    }
  }
}

const appId = readFlag('app');
const packageName = readFlag('package');
const packageDir = readFlag('package-dir');
const finalizeOnly = args['finalize-only'];
const requestedRuntimeDir = readFlag('runtime-dir');

if (appId === undefined || appId === '') {
  fail('--app is required');
}

if (packageName === undefined || packageName === '') {
  fail('--package is required');
}

if (packageDir === undefined || packageDir === '') {
  fail('--package-dir is required');
}

assertRelativePath('--package-dir', packageDir);
assertRelativePath('--app', appId);
if (appId.split(/[\\/]/u).length !== 1 || appId === '.') {
  fail('--app must be a service identifier');
}
if (Boolean(requestedRuntimeDir) !== finalizeOnly) {
  fail('--finalize-only and --runtime-dir must be used together');
}
if (requestedRuntimeDir !== undefined) {
  assertRelativePath('--runtime-dir', requestedRuntimeDir);
}

const appRoot = path.resolve(workspaceRoot, packageDir);
const appOutputDir = resolveDeployOutputDirectory(appRoot, 'node');
const runtimeDir = requestedRuntimeDir !== undefined
  ? path.resolve(workspaceRoot, requestedRuntimeDir)
  : path.join(workspaceRoot, '.zerops/runtime', appId);

assertInsideWorkspace('package directory', appRoot);
assertInsideWorkspace('runtime directory', runtimeDir);
const runtimeRelative = path.relative(
  path.join(workspaceRoot, '.zerops/runtime'),
  runtimeDir,
);
if (
  runtimeRelative === '' ||
  runtimeRelative.startsWith('..') ||
  path.isAbsolute(runtimeRelative)
) {
  fail('--runtime-dir must be a service directory inside .zerops/runtime');
}
// Finalization replaces node_modules. Never follow a staged-runtime symlink,
// including one that points to another directory inside the workspace.
let runtimeAncestor = runtimeDir;
while (runtimeAncestor !== workspaceRoot) {
  if (
    fs.lstatSync(runtimeAncestor, { throwIfNoEntry: false })?.isSymbolicLink() === true
  ) {
    fail('runtime directory must not contain symlinks');
  }
  runtimeAncestor = path.dirname(runtimeAncestor);
}
if (readJson(path.join(appRoot, 'package.json')).name !== packageName) {
  fail('--package must match --package-dir/package.json name');
}

if (!finalizeOnly) {
  const sourceSnapshot = snapshotWorkspaceSourceFiles();
  try {
    run('pnpm', ['--filter', packageName, 'run', 'node:build']);
  } finally {
    restoreWorkspaceSourceFiles(sourceSnapshot);
  }

  if (!fs.existsSync(appOutputDir)) {
    fail(
      `Modern.js Node deploy did not produce ${path.relative(workspaceRoot, appOutputDir)}`,
    );
  }

  fs.rmSync(runtimeDir, { force: true, recursive: true });
  fs.mkdirSync(path.dirname(runtimeDir), { recursive: true });
  fs.cpSync(appOutputDir, runtimeDir, { recursive: true });
}

const entryPath = path.join(runtimeDir, 'index.js');
if (!finalizeOnly && !fs.existsSync(entryPath)) {
  fail(
    `Modern.js Node deploy output is missing ${path.relative(workspaceRoot, entryPath)}`,
  );
}

const packageJsonPath = path.join(runtimeDir, 'package.json');
const packageJsonStat = fs.lstatSync(packageJsonPath, {
  throwIfNoEntry: false,
});
if (packageJsonStat?.isSymbolicLink() === true) {
  fail('runtime package.json must not be a symlink');
}
if (finalizeOnly && packageJsonStat?.isFile() !== true) {
  fail('--finalize-only requires an existing runtime package.json');
}
/** @type {PackageJson} */
const runtimePackage = fs.existsSync(packageJsonPath)
  ? readJson(packageJsonPath)
  : {};
if (
  finalizeOnly &&
  (typeof runtimePackage.scripts?.serve !== 'string' ||
    runtimePackage.scripts.serve.trim() === '')
) {
  fail('--finalize-only requires an existing runtime serve script');
}
normalizeRuntimePackageDependencies(runtimePackage);
removeIncompatiblePlatformDependencies(runtimePackage);

runtimePackage.private = true;
runtimePackage.name ??= `${appId}-zerops-runtime`;
runtimePackage.scripts = {
  ...(runtimePackage.scripts ?? {}),
  serve: runtimePackage.scripts?.serve ?? 'node index.js',
};

writeJson(packageJsonPath, runtimePackage);
installRuntimeDependencies(runtimePackage);

console.log(
  `[ultramodern:zerops] materialized ${appId} runtime at ${path.relative(
    workspaceRoot,
    runtimeDir,
  )}`,
);

/** @param {PackageJson} packageJson */
function normalizeRuntimePackageDependencies(packageJson) {
  const cohortFile = path.join(
    workspaceRoot,
    'node_modules/@modern-js/ultramodern-create/release-cohort.json',
  );
  const cohort = fs.existsSync(cohortFile)
    ? parseUltramodernReleaseCohort(
        JSON.parse(fs.readFileSync(cohortFile, 'utf-8')),
      )
    : undefined;
  const packageSource = readWorkspacePackageSource(workspaceRoot);
  const { modernPackageVersion } = packageSource;
  const aliasPrefix =
    'aliasScope' in packageSource && 'aliasPackageNamePrefix' in packageSource
      ? `@${packageSource.aliasScope}/${packageSource.aliasPackageNamePrefix}`
      : undefined;
  const officialNames = new Map(
    Object.entries(cohort?.aliases ?? {}).map(([source, target]) => [
      target,
      source,
    ]),
  );
  for (const section of dependencySections) {
    const dependencies = packageJson[section];
    if (
      dependencies === null ||
      typeof dependencies !== 'object' ||
      Array.isArray(dependencies)
    ) {
      continue;
    }

    for (const dependencyName of Object.keys(dependencies)) {
      const targetName = cohort?.aliases[dependencyName];
      const officialPackageName =
        officialNames.get(dependencyName) ??
        (cohort === undefined &&
        aliasPrefix !== undefined &&
        dependencyName.startsWith(aliasPrefix)
          ? `@modern-js/${dependencyName.slice(aliasPrefix.length)}`
          : undefined);
      if (typeof dependencies[dependencyName] !== 'string') {
        fail(`Runtime dependency ${dependencyName} must have a string request`);
      }
      if (dependencies[dependencyName].startsWith('catalog:')) {
        if (
          dependencies[dependencyName] !== 'catalog:ultramodern' ||
          cohort === undefined ||
          (!Boolean(targetName) && !Boolean(officialPackageName))
        ) {
          fail(
            `Runtime dependency ${dependencyName} has no installed release identity for ${dependencies[dependencyName]}`,
          );
        }
        dependencies[dependencyName] = Boolean(targetName)
          ? `npm:${targetName}@${cohort.release.version}`
          : cohort.release.version;
      }
      if (officialPackageName !== undefined && officialPackageName !== '') {
        const version = cohort?.release.version ?? modernPackageVersion;
        dependencies[dependencyName] = version;
        dependencies[officialPackageName] ??=
          `npm:${dependencyName}@${version}`;
      }
    }
  }
}

/**
 * @param {PlatformField | undefined} field
 * @param {string} current
 */
function platformFieldAllows(field, current) {
  const values = typeof field === 'string' ? [field] : (field ?? []);
  if (values.includes(`!${current}`) || values.includes('!*')) {
    return false;
  }
  const allowed = values.filter((value) => !value.startsWith('!'));
  return (
    allowed.length === 0 || allowed.includes(current) || allowed.includes('any')
  );
}

/** @param {PackageJson} manifest */
function removeIncompatiblePlatformDependencies(manifest) {
  const modulesFile = path.join(workspaceRoot, 'node_modules/.modules.yaml');
  const modules = fs.existsSync(modulesFile)
    ? yaml.load(fs.readFileSync(modulesFile, 'utf8'))
    : {};
  const virtualStore = path.resolve(
    workspaceRoot,
    'node_modules',
    typeof modules === 'object' &&
      modules !== null &&
      'virtualStoreDir' in modules &&
      typeof modules.virtualStoreDir === 'string'
      ? modules.virtualStoreDir
      : '.pnpm',
  );
  const storeEntries = fs.existsSync(virtualStore)
    ? fs.readdirSync(virtualStore)
    : [];
  for (const section of dependencySections) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      const candidates = [appRoot, workspaceRoot].map((root) =>
        path.join(root, 'node_modules', name, 'package.json'),
      );
      for (const entry of storeEntries) {
        if (entry.startsWith(`${name.replaceAll('/', '+')}@`)) {
          candidates.push(
            path.join(
              virtualStore,
              entry,
              'node_modules',
              name,
              'package.json',
            ),
          );
        }
      }
      const installed = candidates
        .filter((file) => fs.existsSync(file))
        .map(readJson)
        .find((value) => value.name === name && value.version === version);
      if (
        installed !== undefined &&
        (!platformFieldAllows(installed.os, process.platform) ||
          !platformFieldAllows(installed.cpu, process.arch))
      ) {
        delete manifest[section]?.[name];
        console.log(
          `[ultramodern:zerops] excluded ${name}@${version} from ${process.platform}/${process.arch} runtime`,
        );
      }
    }
  }
}

/** @param {string} lockfileText */
function lockedRegistryOverrides(lockfileText) {
  /** @type {Map<string, Set<string>>} */
  const versions = new Map();
  for (const document of yaml.loadAll(lockfileText)) {
    if (
      typeof document !== 'object' ||
      document === null ||
      !('packages' in document) ||
      typeof document.packages !== 'object' ||
      document.packages === null
    ) {
      continue;
    }
    for (const key of Object.keys(document.packages)) {
      const separator = key.lastIndexOf('@');
      const name = key.slice(0, separator);
      const version = key.slice(separator + 1);
      if (
        separator > 0 &&
        !name.includes('@', 1) &&
        /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version)
      ) {
        const requests = versions.get(name) ?? new Set();
        requests.add(version);
        versions.set(name, requests);
      }
    }
  }
  return Object.fromEntries(
    [...versions]
      .filter(([, values]) => values.size === 1)
      .map(([name, values]) => [name, [...values][0]]),
  );
}

/** @param {PackageJson} runtimePackage */
function installRuntimeDependencies(runtimePackage) {
  const installDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `ultramodern-zerops-${appId}-`),
  );

  try {
    const workspacePackages = collectWorkspacePackages();
    const installPackage = structuredClone(runtimePackage);
    const localDependencies = removeWorkspaceDependencies(
      installPackage,
      workspacePackages,
    );

    const direct = new Set([
      ...Object.keys(installPackage.dependencies ?? {}),
      ...Object.keys(installPackage.optionalDependencies ?? {}),
    ]);
    const overrides = Object.fromEntries(
      Object.entries(
        lockedRegistryOverrides(
          fs.readFileSync(path.join(workspaceRoot, 'pnpm-lock.yaml'), 'utf8'),
        ),
      ).filter(([name]) => !direct.has(name)),
    );
    writeJson(path.join(installDir, 'package.json'), {
      ...installPackage,
      overrides,
    });
    run(
      'npm',
      [
        'install',
        '--omit=dev',
        '--no-audit',
        '--fund=false',
        '--legacy-peer-deps',
      ],
      {
        cwd: installDir,
      },
    );

    fs.rmSync(path.join(runtimeDir, 'node_modules'), {
      force: true,
      recursive: true,
    });
    if (fs.existsSync(path.join(installDir, 'node_modules'))) {
      fs.cpSync(
        path.join(installDir, 'node_modules'),
        path.join(runtimeDir, 'node_modules'),
        {
          recursive: true,
        },
      );
    }

    for (const dependency of localDependencies) {
      copyWorkspacePackage(dependency, workspacePackages);
    }
  } finally {
    fs.rmSync(installDir, { force: true, recursive: true });
  }
}

function collectWorkspacePackages() {
  /** @type {Map<string, string>} */
  const packages = new Map();

  for (const directory of ['packages', 'apps', 'verticals']) {
    const absoluteDirectory = path.join(workspaceRoot, directory);
    if (!fs.existsSync(absoluteDirectory)) {
      continue;
    }

    for (const entry of fs.readdirSync(absoluteDirectory, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) {
        continue;
      }

      const packageDirectory = path.join(absoluteDirectory, entry.name);
      const packageJsonPath = path.join(packageDirectory, 'package.json');
      if (!fs.existsSync(packageJsonPath)) {
        continue;
      }

      const packageJson = readJson(packageJsonPath);
      if (typeof packageJson.name === 'string') {
        packages.set(packageJson.name, packageDirectory);
      }
    }
  }

  return packages;
}

/**
 * @param {PackageJson} packageJson
 * @param {Map<string, string>} workspacePackages
 */
function removeWorkspaceDependencies(packageJson, workspacePackages) {
  const localDependencies = [];
  for (const section of dependencySections) {
    const dependencies = packageJson[section];
    if (
      dependencies === null ||
      typeof dependencies !== 'object' ||
      Array.isArray(dependencies)
    ) {
      continue;
    }

    for (const dependencyName of Object.keys(dependencies)) {
      if (workspacePackages.has(dependencyName)) {
        localDependencies.push(dependencyName);
        delete dependencies[dependencyName];
      }
    }
  }

  return localDependencies;
}

/**
 * @param {string} packageName
 * @param {Map<string, string>} workspacePackages
 */
function copyWorkspacePackage(packageName, workspacePackages) {
  const sourceDirectory = workspacePackages.get(packageName);
  if (sourceDirectory === undefined || sourceDirectory === '') {
    return;
  }

  const targetDirectory = path.join(
    runtimeDir,
    'node_modules',
    ...packageName.split('/'),
  );
  fs.rmSync(targetDirectory, { force: true, recursive: true });
  fs.mkdirSync(path.dirname(targetDirectory), { recursive: true });
  fs.cpSync(sourceDirectory, targetDirectory, {
    filter: (sourcePath) =>
      !['node_modules', '.output', 'dist-cloudflare'].includes(path.basename(sourcePath)),
    recursive: true,
  });
  makeWorkspacePackageRuntimeSafe(targetDirectory);
}

/** @param {string} packageDirectory */
function makeWorkspacePackageRuntimeSafe(packageDirectory) {
  const packageJsonPath = path.join(packageDirectory, 'package.json');
  if (fs.existsSync(packageJsonPath)) {
    const packageJson = readJson(packageJsonPath);
    packageJson.exports = rewriteTsExports(packageJson.exports);
    writeJson(packageJsonPath, packageJson);
  }

  for (const tsFile of listTsFiles(packageDirectory)) {
    const jsFile = tsFile.replace(/\.ts$/u, '.js');
    fs.writeFileSync(
      jsFile,
      transpileGeneratedPackageTs(fs.readFileSync(tsFile, 'utf-8'), tsFile),
      'utf-8',
    );
  }
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function rewriteTsExports(value) {
  if (typeof value === 'string') {
    return value.replace(/\.ts$/u, '.js');
  }

  if (Array.isArray(value)) {
    return value.map(rewriteTsExports);
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        rewriteTsExports(entry),
      ]),
    );
  }

  return value;
}

/**
 * @param {string} directory
 * @returns {string[]}
 */
function listTsFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTsFiles(entryPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      files.push(entryPath);
    }
  }

  return files;
}

/**
 * @param {string} source
 * @param {string} sourcefile
 */
function transpileGeneratedPackageTs(source, sourcefile) {
  let code = transformSync(source, {
    loader: 'ts',
    format: 'esm',
    target: 'node26',
    sourcefile,
    legalComments: 'inline',
  }).code;
  /** @type {{start: number, end: number, value: string}[]} */
  const replacements = [];
  /** @param {unknown} node */
  function visit(node) {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (
      node === null ||
      typeof node !== 'object' ||
      !('type' in node) ||
      typeof node.type !== 'string'
    )
      return;

    /** @type {unknown} */
    let specifier;
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration' ||
      node.type === 'ImportExpression'
    ) {
      if ('source' in node) specifier = node.source;
    } else if (
      node.type === 'CallExpression' &&
      'callee' in node &&
      node.callee !== null &&
      typeof node.callee === 'object' &&
      'type' in node.callee &&
      node.callee.type === 'Import' &&
      'arguments' in node &&
      Array.isArray(node.arguments)
    ) {
      specifier = node.arguments[0];
    }
    if (
      specifier !== null &&
      typeof specifier === 'object' &&
      'type' in specifier &&
      specifier.type === 'StringLiteral' &&
      'value' in specifier &&
      typeof specifier.value === 'string' &&
      'start' in specifier &&
      typeof specifier.start === 'number' &&
      'end' in specifier &&
      typeof specifier.end === 'number' &&
      /^\.{1,2}\//u.test(specifier.value) &&
      specifier.value.endsWith('.ts')
    ) {
      replacements.push({
        start: specifier.start,
        end: specifier.end,
        value: JSON.stringify(`${specifier.value.slice(0, -3)}.js`),
      });
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(parse(code, { sourceType: 'module' }));
  for (const replacement of replacements.sort(
    (left, right) => right.start - left.start,
  )) {
    code =
      code.slice(0, replacement.start) +
      replacement.value +
      code.slice(replacement.end);
  }
  return code;
}
